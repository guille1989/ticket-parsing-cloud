import { AttributeValue, ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { GetCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";
import type { DynamoDBBatchResponse, DynamoDBRecord, DynamoDBStreamEvent } from "aws-lambda";

import { tryBedrockFallback } from "../parsing/bedrockFallback.js";
import { isNotASale } from "../parsing/bedrockShared.js";
import { tryBedrockVision } from "../parsing/bedrockVision.js";
import { checkEconomicCoherence } from "../parsing/economicCoherence.js";
import { extractRasterTiles, looksRasterDominant, readEscpos } from "../parsing/escpos.js";
import { getParser } from "../parsing/registry.js";
import { parseCreditNotePdfText } from "../parsing/creditNotePdf.js";
import { decodeXmlBytes, parseUblInvoice, readUblIdentity, ublDedupHash } from "../parsing/ubl.js";
import type { ParsedTicket } from "../parsing/types.js";
import { ddb, dedupKey, RAW_BUCKET, sellerKey, ticketKey, ticketStatusGsiKey, TICKETS_TABLE } from "../shared/dynamo.js";
import { getTenant } from "../shared/tenant.js";
import { ParseJobMessage, SellerRecord, TicketRecord } from "../shared/types.js";

const s3 = new S3Client({});

/**
 * Sigue siendo `failed` (no `discarded`: esa transición es solo del dueño,
 * ver `review/handler.ts`), pero con un motivo que no se confunda con un
 * error de OCR — Loggro imprime el "Comprobante Informe Diario" en la misma
 * impresora que las facturas, así que llega uno por cada cierre de caja.
 */
const NOT_A_SALE_REASON =
  "el documento no es una venta: es un reporte de caja (informe diario / cierre) con los totales por medio de pago";

/**
 * Dispara directo del Stream de la tabla Tickets — ver el comentario en
 * `ticket-parsing-cloud-stack.ts` sobre por qué no hay una cola SQS
 * intermedia entre `ingest` y este Lambda.
 */
export async function handler(event: DynamoDBStreamEvent): Promise<DynamoDBBatchResponse> {
  const batchItemFailures: { itemIdentifier: string }[] = [];

  for (const record of event.Records) {
    try {
      await processRecord(record);
    } catch (err) {
      // Error transitorio (S3/DynamoDB caído, throttling, etc.) — dejamos
      // que el event source mapping reintente este registro puntual y
      // eventualmente lo mande a la DLQ si sigue fallando.
      console.error(`[parser] error transitorio en registro ${record.dynamodb?.SequenceNumber}:`, err);
      if (record.dynamodb?.SequenceNumber) {
        batchItemFailures.push({ itemIdentifier: record.dynamodb.SequenceNumber });
      }
    }
  }

  return { batchItemFailures };
}

async function processRecord(record: DynamoDBRecord): Promise<void> {
  // El vendedor leído del PDF de una factura (lo escribe `ingest`): se une al
  // ticket de esa factura si ya existe. Si todavía no, lo recoge el parseo del XML.
  if (record.dynamodb?.Keys?.sk?.S?.startsWith("SELLER#")) {
    await applySellerToTicket(record);
    return;
  }

  // Solo tickets nuevos sin procesar todavía. Un MODIFY (ej. cuando este
  // mismo Lambda actualiza el ticket a parsed/failed más abajo) no tiene
  // que volver a dispararse a sí mismo.
  if (record.eventName !== "INSERT" || !record.dynamodb?.NewImage) return;

  const item = unmarshall(record.dynamodb.NewImage as Record<string, AttributeValue>) as TicketRecord;
  if (item.status !== "pending") return;

  const message: ParseJobMessage = {
    tenantId: item.tenantId,
    ticketId: item.ticketId,
    capturedAt: item.capturedAt,
    rawS3Key: item.rawS3Key,
    port: item.port,
    agentId: item.agentId,
    rawKind: item.rawKind,
  };

  // Del Stream: solo se escribe si el ticket SIGUE en pending. La imagen del
  // evento es la del INSERT, así que una re-entrega (reintento del batch, que
  // reprocesa los registros posteriores al primer fallo) llega con `pending`
  // aunque el ticket ya haya avanzado — p. ej. un humano lo descartó en la
  // revisión. Sin esta condición, el parseo lo pisaría y el importe descartado
  // volvería a las estadísticas.
  await reprocessTicket(message, { onlyIfPending: true });
}

export interface ReprocessOptions {
  /**
   * Solo escribir si el ticket sigue en `pending` (el camino automático del
   * Stream). El reproceso manual (`scripts/reparse-ticket.ts`) NO lo pone: ahí
   * se quiere sobreescribir un ticket que ya salió de `pending`.
   */
  onlyIfPending?: boolean;
}

/** El mensaje más la política de escritura, para no pasar las opciones por cada función interna. */
type ParseJob = ParseJobMessage & { onlyIfPending: boolean };

/**
 * El parseo en sí — separado de `processRecord` (que solo sabe desarmar un
 * evento del Stream) para poder reusarlo desde `scripts/reparse-ticket.ts`.
 * Ese script arma el mismo `ParseJobMessage` a partir de un ticket que ya
 * existe (típicamente uno en `status: "failed"`) y llama a esto directo,
 * sin pasar por una escritura nueva en DynamoDB — así se puede reprocesar
 * un ticket viejo después de arreglar un bug de parseo/prompt, sin
 * necesidad de que el agente lo vuelva a subir.
 */
export async function reprocessTicket(message: ParseJobMessage, options: ReprocessOptions = {}): Promise<void> {
  await parseTicket({ ...message, onlyIfPending: options.onlyIfPending === true });
}

async function parseTicket(message: ParseJob): Promise<void> {
  const tenant = await getTenant(message.tenantId);
  if (!tenant) {
    // No es transitorio: el tenant no existe (se borró, o el mensaje está
    // corrompido). Reintentar no lo va a arreglar — se marca fallido y se
    // consume el mensaje.
    await markFailed(message, "tenant no encontrado");
    return;
  }

  // Una factura electrónica (XML UBL) se lee de forma determinística y no usa
  // el parser por puerto del tenant, así que se resuelve antes de buscarlo.
  if (message.rawKind === "ubl") {
    await reprocessUblInvoice(message);
    return;
  }
  // Igual la nota crédito leída del texto de su PDF: determinística, con el vendedor ya incluido.
  if (message.rawKind === "pdfnote") {
    await reprocessCreditNotePdf(message);
    return;
  }

  const parserId = tenant.portParsers?.[message.port] ?? tenant.parserId;
  const parser = getParser(parserId);
  if (!parser) {
    await markFailed(message, `parser desconocido: ${parserId}`);
    return;
  }

  // Leído acá (no a nivel de módulo) para que quede desactivado con solo no
  // setear la variable (tests, o mientras no se habilite Bedrock) sin
  // depender de cuándo se importa este archivo.
  const bedrockModelId = process.env.BEDROCK_MODEL_ID;

  const raw = await s3.send(new GetObjectCommand({ Bucket: RAW_BUCKET, Key: message.rawS3Key }));

  // La captura de spool (`rawKind: "escpos"`) sube los bytes ESC/POS crudos,
  // que pueden ser texto O una imagen raster (varios POS, Loggro incluido,
  // imprimen la factura entera como bitmap). Se resuelve acá cuál es: si es
  // imagen, va por OCR con Bedrock vision; si es texto ESC/POS, se extrae el
  // texto y sigue por el camino determinístico de siempre (el `parser` de
  // arriba no se usa en el camino imagen).
  let rawText: string;
  if (message.rawKind === "escpos") {
    const bytes = Buffer.from((await raw.Body?.transformToByteArray()) ?? new Uint8Array());
    const content = readEscpos(bytes);

    if (looksRasterDominant(content)) {
      if (!bedrockModelId) {
        await markFailed(message, "ticket-imagen (ESC/POS raster) y el OCR con Bedrock no está habilitado");
        return;
      }
      const tiles = extractRasterTiles(bytes).map((tile) => tile.png);
      const visionResult = await tryBedrockVision(tiles, bedrockModelId);
      if (isNotASale(visionResult)) {
        await markFailed(message, NOT_A_SALE_REASON);
        return;
      }
      const vision = coherentOrNull(visionResult);
      if (!vision.ticket) {
        await markFailed(
          message,
          vision.incoherenceReason
            ? `el OCR del ticket-imagen no dio un resultado coherente: ${vision.incoherenceReason}`
            : "Bedrock vision no pudo extraer un ticket de la imagen",
        );
        return;
      }
      // Igual que el fallback de texto: lo que resuelve un LLM nunca llega
      // directo a "parsed" — queda en revisión hasta medir precisión real.
      await markParsed(message, vision.ticket, "bedrock-vision", "needs_review");
      return;
    }

    rawText = content.text;
  } else {
    rawText = (await raw.Body?.transformToString()) ?? "";
  }

  // Ninguno de los dos caminos de parseo verifica que sus propios números
  // cierren entre sí — un total inventado (por regex mal armado, o por
  // Bedrock alucinando) pasaría igual como "parsed" sin este chequeo. Si el
  // determinístico da un resultado incoherente, se intenta igual con
  // Bedrock antes de rendirse (ver `parsing/economicCoherence.ts`).
  const deterministic = coherentOrNull(parser.parse(rawText));
  let parsed = deterministic.ticket;
  let parsedBy: NonNullable<TicketRecord["parsedBy"]> = "deterministic";
  let incoherenceReason = deterministic.incoherenceReason;

  if (!parsed && bedrockModelId) {
    const fallbackResult = await tryBedrockFallback(rawText, bedrockModelId);
    if (isNotASale(fallbackResult)) {
      await markFailed(message, NOT_A_SALE_REASON);
      return;
    }
    const fallback = coherentOrNull(fallbackResult);
    parsed = fallback.ticket;
    parsedBy = "bedrock-fallback";
    if (fallback.incoherenceReason) incoherenceReason = fallback.incoherenceReason;
  }

  if (!parsed) {
    const reason = incoherenceReason
      ? `el resultado del parseo no es económicamente coherente: ${incoherenceReason}`
      : bedrockModelId
        ? `ni el parser "${parserId}" ni el fallback de Bedrock pudieron extraer un ticket válido`
        : `el parser "${parserId}" no pudo extraer un ticket válido`;
    await markFailed(message, reason);
    return;
  }

  // El determinístico es el único camino que llega a "parsed" directo — un
  // LLM puede alucinar de forma internamente consistente (números que
  // cierran entre sí pero no reflejan el ticket real), así que todo lo que
  // resuelve Bedrock queda pendiente de revisión humana hasta medir
  // precisión real. El mecanismo para promover needs_review -> parsed (o
  // rechazar) queda pendiente, no existe todavía.
  const status: "parsed" | "needs_review" = parsedBy === "deterministic" ? "parsed" : "needs_review";
  await markParsed(message, parsed, parsedBy, status);
}

/**
 * A diferencia de un ticket de impresora, el XML de una factura trae los
 * montos exactos y ya validados por su emisor, así que sin LLM de por medio
 * llega directo a `parsed`. Lo que no es una venta (o no cierra) queda
 * `failed` con el motivo a la vista.
 */
async function reprocessUblInvoice(message: ParseJob): Promise<void> {
  const raw = await s3.send(new GetObjectCommand({ Bucket: RAW_BUCKET, Key: message.rawS3Key }));
  const bytes = Buffer.from((await raw.Body?.transformToByteArray()) ?? new Uint8Array());
  const xml = decodeXmlBytes(bytes);
  const result = parseUblInvoice(xml);
  if (result.kind !== "sale") {
    await markFailed(message, result.reason);
    return;
  }
  // El vendedor no viene en el XML: si el PDF de esta factura ya llegó, se une acá.
  // Una nota crédito hereda el de la factura que corrige (así lo restado queda en el mismo vendedor).
  const seller = await findSellerForInvoice(message.tenantId, xml, result.ticket.referencedDocument);
  if (seller) {
    result.ticket.sellerId = seller.sellerId;
    result.ticket.sellerName = seller.sellerName;
  }
  await markParsed(message, result.ticket, "deterministic", "parsed");
}

/**
 * Una nota crédito cuyo documento es el texto de su PDF (ver `parsing/creditNotePdf.ts`).
 * Si los montos no cierran con los totales impresos queda `failed` con el motivo a la vista,
 * como una factura XML que no cierra: no se guarda una cifra dudosa.
 */
async function reprocessCreditNotePdf(message: ParseJob): Promise<void> {
  const raw = await s3.send(new GetObjectCommand({ Bucket: RAW_BUCKET, Key: message.rawS3Key }));
  const text = Buffer.from((await raw.Body?.transformToByteArray()) ?? new Uint8Array()).toString("utf-8");
  const result = parseCreditNotePdfText(text);
  if (result.kind !== "credit_note") {
    await markFailed(message, result.reason);
    return;
  }
  await markParsed(message, result.ticket, "deterministic", "parsed");
}

/** El vendedor que dejó el PDF de la factura de este XML, o `undefined` si el PDF no llegó (todavía). */
async function findSellerForInvoice(tenantId: string, xml: string, referencedDocument?: string): Promise<SellerRecord | undefined> {
  const identity = readUblIdentity(xml);
  if ("error" in identity) return undefined;
  // Una nota crédito trae su propio vendedor en su PDF (que puede ser distinto al de
  // la factura); si ese PDF no llegó, hereda el de la factura que corrige.
  const candidates = [identity.documentNumber];
  if (identity.kind === "credit_note" && referencedDocument) candidates.push(referencedDocument);
  for (const documentNumber of candidates) {
    const found = await ddb.send(
      new GetCommand({
        TableName: TICKETS_TABLE,
        Key: sellerKey(tenantId, ublDedupHash(identity.issuerId, documentNumber)),
        ConsistentRead: true,
      }),
    );
    if (found.Item) return found.Item as SellerRecord;
  }
  return undefined;
}

/**
 * Une el vendedor de un PDF al ticket de su factura. El ticket se encuentra por
 * el marcador de deduplicación de esa factura (mismo hash que el registro del
 * vendedor), que guarda su `ticketId` y `capturedAt`. Si el XML aún no se
 * procesó no hay nada que hacer: `findSellerForInvoice` lo recoge al parsearlo.
 */
async function applySellerToTicket(record: DynamoDBRecord): Promise<void> {
  if (record.eventName === "REMOVE" || !record.dynamodb?.NewImage) return;
  const seller = unmarshall(record.dynamodb.NewImage as Record<string, AttributeValue>) as SellerRecord;
  const hash = ublDedupHash(seller.issuerId, seller.documentNumber);

  const marker = (
    await ddb.send(new GetCommand({ TableName: TICKETS_TABLE, Key: dedupKey(seller.tenantId, hash), ConsistentRead: true }))
  ).Item as { ticketId?: string; capturedAt?: string } | undefined;
  if (!marker?.ticketId) {
    console.log(`[parser] vendedor de ${seller.documentNumber} (tenant ${seller.tenantId}): la factura aún no llegó, queda a la espera`);
    return;
  }

  const key = marker.capturedAt
    ? ticketKey(seller.tenantId, marker.capturedAt, marker.ticketId)
    : await findTicketKey(seller.tenantId, marker.ticketId);
  if (!key) {
    console.warn(`[parser] vendedor de ${seller.documentNumber}: no se encontró el ticket ${marker.ticketId} (tenant ${seller.tenantId})`);
    return;
  }

  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TICKETS_TABLE,
        Key: key,
        UpdateExpression: "SET sellerId = :id, sellerName = :name",
        // Solo si el ticket ya existe y el dato cambia: reenviar el mismo PDF no
        // debe reescribir la copia analítica.
        ConditionExpression: "attribute_exists(pk) AND (attribute_not_exists(sellerId) OR sellerId <> :id OR sellerName <> :name)",
        ExpressionAttributeValues: { ":id": seller.sellerId, ":name": seller.sellerName },
      }),
    );
    console.log(`[parser] vendedor unido al ticket ${marker.ticketId}: factura ${seller.documentNumber} (tenant ${seller.tenantId})`);
  } catch (err) {
    if (!(err instanceof ConditionalCheckFailedException)) throw err;
    // El ticket aún no está escrito (lo recoge su parseo) o ya tenía este vendedor.
  }
}

/** Para marcadores anteriores a que guardaran `capturedAt`: busca el ticket por su id dentro del tenant. */
async function findTicketKey(tenantId: string, ticketId: string): Promise<{ pk: string; sk: string } | undefined> {
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: TICKETS_TABLE,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        FilterExpression: "ticketId = :ticketId",
        ExpressionAttributeValues: { ":pk": `TENANT#${tenantId}`, ":prefix": "TICKET#", ":ticketId": ticketId },
        ProjectionExpression: "pk, sk",
        ExclusiveStartKey: startKey,
      }),
    );
    const hit = page.Items?.[0];
    if (hit) return { pk: hit.pk as string, sk: hit.sk as string };
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return undefined;
}

function coherentOrNull(candidate: ParsedTicket | null): { ticket: ParsedTicket | null; incoherenceReason?: string } {
  if (!candidate) return { ticket: null };
  const coherence = checkEconomicCoherence(candidate);
  return coherence.ok ? { ticket: candidate } : { ticket: null, incoherenceReason: coherence.reason };
}

/** Campos que solo traen las facturas electrónicas: se escriben únicamente cuando el parseo los encontró. */
const OPTIONAL_STRING_FIELDS = ["documentNumber", "docType", "referencedDocument", "customerName", "customerId", "purchaseOrder", "paymentDueDate", "paymentMethod", "sellerId", "sellerName"] as const;

/**
 * Escribe el resultado del parseo. En el camino automático (`onlyIfPending`) la
 * escritura es condicional a que el ticket siga en `pending`: si ya avanzó
 * (parsed, needs_review, discarded...), el evento es una re-entrega y se
 * descarta sin tocarlo. No es un error transitorio — reintentar no cambiaría
 * nada — así que no se propaga para que el batch no lo reintente.
 */
async function writeGuarded(message: ParseJob, command: UpdateCommand, what: string): Promise<void> {
  try {
    await ddb.send(command);
  } catch (err) {
    if (!message.onlyIfPending || !(err instanceof ConditionalCheckFailedException)) throw err;
    console.log(
      `[parser] ticket ${message.ticketId} (tenant ${message.tenantId}) ya no está pending: ` +
        `se ignora la re-entrega del evento y no se escribe ${what}`,
    );
  }
}

/** Condición extra de las escrituras automáticas; vacía en el reproceso manual. */
function pendingGuard(message: ParseJob): { ConditionExpression?: string; extraValues: Record<string, string> } {
  return message.onlyIfPending
    ? { ConditionExpression: "#status = :pending", extraValues: { ":pending": "pending" } }
    : { extraValues: {} };
}

async function markParsed(
  message: ParseJob,
  parsed: ParsedTicket,
  parsedBy: NonNullable<TicketRecord["parsedBy"]>,
  status: "parsed" | "needs_review",
): Promise<void> {
  const optional = OPTIONAL_STRING_FIELDS.filter((field) => parsed[field] !== undefined);
  const guard = pendingGuard(message);
  await writeGuarded(
    message,
    new UpdateCommand({
      TableName: TICKETS_TABLE,
      Key: ticketKey(message.tenantId, message.capturedAt, message.ticketId),
      UpdateExpression:
        "SET #status = :status, parsedAt = :parsedAt, #items = :items, #total = :total, #tax = :tax, discount = :discount, tip = :tip, parsedBy = :parsedBy, gsi1pk = :gsi1pk, gsi1sk = :gsi1sk" +
        optional.map((field) => `, ${field} = :${field}`).join(""),
      ConditionExpression: guard.ConditionExpression,
      ExpressionAttributeNames: { "#status": "status", "#total": "total", "#items": "items", "#tax": "tax" },
      ExpressionAttributeValues: {
        ...guard.extraValues,
        ":status": status,
        ":parsedAt": new Date().toISOString(),
        ":items": parsed.items,
        ":total": parsed.total,
        ":tax": parsed.tax ?? null,
        ":discount": parsed.discount ?? null,
        ":tip": parsed.tip ?? null,
        ":parsedBy": parsedBy,
        ...Object.fromEntries(optional.map((field) => [`:${field}`, parsed[field]])),
        ...prefixed(ticketStatusGsiKey(message.tenantId, status, message.capturedAt)),
      },
    }),
    status,
  );
}

async function markFailed(message: ParseJob, reason: string): Promise<void> {
  const guard = pendingGuard(message);
  await writeGuarded(
    message,
    new UpdateCommand({
      TableName: TICKETS_TABLE,
      Key: ticketKey(message.tenantId, message.capturedAt, message.ticketId),
      UpdateExpression: "SET #status = :status, failReason = :reason, gsi1pk = :gsi1pk, gsi1sk = :gsi1sk",
      ConditionExpression: guard.ConditionExpression,
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ...guard.extraValues,
        ":status": "failed",
        ":reason": reason,
        ...prefixed(ticketStatusGsiKey(message.tenantId, "failed", message.capturedAt)),
      },
    }),
    "failed",
  );
}

function prefixed(gsiKey: { gsi1pk: string; gsi1sk: string }) {
  return { ":gsi1pk": gsiKey.gsi1pk, ":gsi1sk": gsiKey.gsi1sk };
}
