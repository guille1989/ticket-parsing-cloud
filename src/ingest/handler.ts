import { createHash } from "node:crypto";

import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";

import { isCreditNotePdfText } from "../parsing/creditNotePdf.js";
import { parseInvoicePdfText } from "../parsing/invoicePdf.js";
import { decodeXmlBytes, isSaleDocument, readUblIdentity, ublDedupHash } from "../parsing/ubl.js";
import { resolveAgentByApiKeyId } from "../shared/agent.js";
import { ddb, dedupKey, RAW_BUCKET, sellerKey, ticketKey, ticketStatusGsiKey, TICKETS_TABLE } from "../shared/dynamo.js";
import { getTenant, resolveTenantByApiKeyId } from "../shared/tenant.js";
import { SellerRecord, TicketRecord } from "../shared/types.js";

type ResolvedTenant = { tenantId: string; blocked: boolean; agentId?: string };

/**
 * Un agente activado por código (ver `agents/activateHandler.ts`) sube con
 * su propia api-key, no la del tenant — se prueba esa resolución primero.
 * La api-key compartida del tenant (onboarding original, `onboard-tenant.ts`)
 * sigue funcionando como fallback para no romper instalaciones existentes.
 *
 * Un tenant bloqueado (`scripts/set-tenant-status.ts`) no puede seguir
 * subiendo tickets aunque su agente ya esté activado y su api-key siga
 * siendo válida — bloquear solo el login del dashboard no alcanza. Cuando
 * resuelve por api-key de AGENTE hace falta una lectura extra a Tenants
 * (el registro del agente no trae el status), cuando resuelve por la
 * api-key compartida del tenant ya viene en el mismo registro.
 */
async function resolveTenantId(apiKeyId: string): Promise<ResolvedTenant | undefined> {
  const agent = await resolveAgentByApiKeyId(apiKeyId);
  if (agent) {
    const tenant = await getTenant(agent.tenantId);
    return { tenantId: agent.tenantId, blocked: tenant?.status === "blocked", agentId: agent.agentId };
  }
  const tenant = await resolveTenantByApiKeyId(apiKeyId);
  if (!tenant) return undefined;
  return { tenantId: tenant.tenantId, blocked: tenant.status === "blocked" };
}

const s3 = new S3Client({});

/**
 * `"text"`: captura serie/TCP, `rawContent` es el texto crudo.
 * `"escpos"`: captura de spool, `rawContent` son los bytes ESC/POS ya
 * decodificados (pueden ser texto o una imagen raster — lo decide el parser).
 */
type RawTicketBody =
  | { ticketId: string; port: string; capturedAt: string; rawKind: "text"; rawContent: string }
  | { ticketId: string; port: string; capturedAt: string; rawKind: "escpos" | "ubl" | "pdftext"; rawContent: Buffer };

/**
 * Lo que sí se guarda como ticket. El texto del PDF de una FACTURA nunca llega a S3 ni a
 * la tabla de tickets (solo aporta el vendedor), pero el de una NOTA CRÉDITO sí: ahí el PDF
 * es la fuente de la nota (`"pdfnote"`), porque el ERP no garantiza dejar su XML.
 */
type TicketRawKind = Exclude<RawTicketBody["rawKind"], "pdftext"> | "pdfnote";

const RAW_EXTENSION = { text: "txt", escpos: "escpos", ubl: "xml", pdfnote: "txt" } as const;
const RAW_CONTENT_TYPE = {
  text: "text/plain; charset=utf-8",
  escpos: "application/octet-stream",
  ubl: "application/xml",
  pdfnote: "text/plain; charset=utf-8",
} as const;

// `ticketId` termina siendo parte de la key de S3 (`tenants/<id>/<ticketId>.<ext>`)
// y del sort key de DynamoDB — exigir forma de UUID (lo que ya genera el
// agente) evita cualquier chance de path traversal o de romper esas claves
// con caracteres raros.
const TICKET_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// `port` se usa como key de un diccionario (`Tenants.portParsers`) y queda
// guardado tal cual — NUNCA en una URL ni en la key de S3. Puede ser un
// identificador tipo COM3 / LPT1, un id lógico de periférico TCP
// (`datafono-caja1`), o —captura de spool— el nombre de la impresora, que
// suele tener espacios y paréntesis ("EPSON TM-T20II Receipt", "HP LaserJet
// (copia 1)"). Se permite todo lo imprimible ASCII salvo comillas y barra
// invertida.
const PORT_PATTERN = /^[\x20-\x21\x23-\x5b\x5d-\x7e]+$/;
const MAX_PORT_LENGTH = 100;
// El mismo formato que produce `new Date().toISOString()` — es lo único
// que manda el agente. `capturedAt` compone el sort key de DynamoDB
// (`TICKET#<capturedAt>#<ticketId>`), así que una fecha inválida rompe el
// orden cronológico de todo el tenant, no solo este ticket.
const ISO_8601_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// Ninguna impresora térmica genera un ticket de TEXTO ni remotamente cerca
// de esto — cota generosa para no bloquear un caso real, pero sí evitar que
// un body gigante llegue a escribirse en S3.
const MAX_RAW_TEXT_BYTES = 64 * 1024;
// El `.SPL` de un ticket con logo raster ronda los 200 KB. El tope real no es el
// de API Gateway (10 MB) sino el de la invocación síncrona de Lambda: 6 MB para
// TODO el evento. Como el agente manda los bytes en base64 dentro de un JSON
// (×4/3), 4 MiB crudos son ~5,6 MB en el cable — cabe con margen para el resto
// del evento y los encabezados. Con 6 MiB crudos (el valor anterior) el cuerpo
// llegaba a 8 MB y la validación aceptaba archivos que nunca podían llegar.
// Va alineado con `SPOOL_MAX_JOB_BYTES` del agente.
export const MAX_RAW_ESCPOS_BYTES = 4 * 1024 * 1024;
// El XML de una factura electrónica ronda los 10-20 KB (con firma digital); 1 MB
// deja margen para una con muchas líneas sin aceptar cualquier cosa.
const MAX_RAW_UBL_BYTES = 1024 * 1024;
// Lo que sube el agente de un PDF de factura es solo su texto (~6 KB, una línea por
// renglón impreso). 256 KB deja margen para una factura con muchas líneas. Solo se lee, no se guarda.
const MAX_RAW_PDF_TEXT_BYTES = 256 * 1024;
const MAX_RAW_BASE64_CHARS = Math.ceil(MAX_RAW_ESCPOS_BYTES / 3) * 4 + 4;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Ventana para descartar contenido idéntico repetido (ver `dedupKey`).
 * Detectado en el piloto de Empanadas: Loggro reenvía el ticket completo
 * como un job de impresión nuevo (mismo tamaño en bytes, mismos bytes) unos
 * segundos después del original, aunque la impresora solo sacó un papel —
 * sin esto, esa venta se registraba y facturaba dos veces. El ticket real
 * (imagen del recibo) lleva número de factura y hora con segundos, así que
 * dos ventas distintas no producen jamás los mismos bytes — 5 minutos da
 * margen de sobra sin riesgo real de descartar una venta legítima.
 */
const DEDUP_WINDOW_SECONDS = 5 * 60;

/**
 * Una factura electrónica se identifica por su número y su emisor, no por sus
 * bytes: el ERP deja dos copias del mismo documento (la exportada y la
 * firmada, con bytes distintos) que pueden aparecer con horas de diferencia, y
 * la ventana de 5 minutos de arriba no las alcanzaría. Un número de factura no
 * se reutiliza, así que el marcador se conserva mucho más.
 */
const DEDUP_UBL_WINDOW_SECONDS = 400 * 24 * 60 * 60;

type BodyValidation ={ ok: true; value: RawTicketBody } | { ok: false; error: string };

export function validateBody(body: unknown): BodyValidation {
  if (!body || typeof body !== "object") {
    return { ok: false, error: "se esperaba un objeto JSON" };
  }
  const b = body as Record<string, unknown>;

  if (typeof b.ticketId !== "string" || !TICKET_ID_PATTERN.test(b.ticketId)) {
    return { ok: false, error: "ticketId inválido, se esperaba un UUID" };
  }
  if (
    typeof b.port !== "string" ||
    b.port.length === 0 ||
    b.port.length > MAX_PORT_LENGTH ||
    !PORT_PATTERN.test(b.port)
  ) {
    return {
      ok: false,
      error: `port inválido (máx ${MAX_PORT_LENGTH} caracteres imprimibles; sin comillas ni barra invertida)`,
    };
  }
  if (typeof b.capturedAt !== "string" || !ISO_8601_PATTERN.test(b.capturedAt) || Number.isNaN(Date.parse(b.capturedAt))) {
    return { ok: false, error: "capturedAt inválido, se esperaba ISO-8601 (ej. 2026-07-27T12:00:00.000Z)" };
  }

  const hasText = b.rawText !== undefined;
  const hasBase64 = b.rawBase64 !== undefined;
  if (hasText === hasBase64) {
    return { ok: false, error: "se esperaba exactamente uno de rawText o rawBase64" };
  }

  const common = { ticketId: b.ticketId, port: b.port, capturedAt: b.capturedAt };

  if (hasBase64) {
    if (b.rawEncoding !== "escpos" && b.rawEncoding !== "ubl" && b.rawEncoding !== "pdftext") {
      return { ok: false, error: 'rawEncoding inválido: con rawBase64 se espera "escpos", "ubl" o "pdftext"' };
    }
    const rawKind = b.rawEncoding;
    const maxBytes = rawKind === "ubl" ? MAX_RAW_UBL_BYTES : rawKind === "pdftext" ? MAX_RAW_PDF_TEXT_BYTES : MAX_RAW_ESCPOS_BYTES;
    if (typeof b.rawBase64 !== "string" || b.rawBase64.length === 0) {
      return { ok: false, error: "rawBase64 inválido, se esperaba base64 no vacío" };
    }
    if (b.rawBase64.length > MAX_RAW_BASE64_CHARS || b.rawBase64.length % 4 !== 0 || !BASE64_PATTERN.test(b.rawBase64)) {
      return { ok: false, error: "rawBase64 inválido o demasiado grande" };
    }
    const rawContent = Buffer.from(b.rawBase64, "base64");
    if (rawContent.length === 0) {
      return { ok: false, error: "rawBase64 no decodifica a ningún byte" };
    }
    if (rawContent.length > maxBytes) {
      return { ok: false, error: `contenido demasiado grande (máx ${maxBytes} bytes, recibidos ${rawContent.length})` };
    }
    return { ok: true, value: { ...common, rawKind, rawContent } };
  }

  if (typeof b.rawText !== "string" || b.rawText.length === 0) {
    return { ok: false, error: "rawText inválido, se esperaba texto no vacío" };
  }
  const rawTextBytes = Buffer.byteLength(b.rawText, "utf-8");
  if (rawTextBytes > MAX_RAW_TEXT_BYTES) {
    return { ok: false, error: `rawText demasiado grande (máx ${MAX_RAW_TEXT_BYTES} bytes, recibidos ${rawTextBytes})` };
  }
  return { ok: true, value: { ...common, rawKind: "text", rawContent: b.rawText } };
}

/**
 * Huella de un envío de impresora: cada campo se codifica con su longitud, así
 * que dónde termina uno y empieza el otro nunca es ambiguo. Concatenarlos a
 * secas hacía que (puerto "COM", texto "3ABC") y (puerto "COM3", texto "ABC")
 * dieran la misma huella.
 */
function contentFingerprint(...fields: (string | Buffer)[]): string {
  const hash = createHash("sha256");
  for (const field of fields) {
    const bytes = typeof field === "string" ? Buffer.from(field, "utf-8") : field;
    hash.update(`${bytes.length}:`, "utf-8");
    hash.update(bytes);
  }
  return hash.digest("hex");
}

/**
 * Lee el vendedor del texto del PDF de una factura y lo deja en un registro `SELLER#`
 * (ver `SellerRecord`). No busca el ticket de esa factura: este Lambda solo
 * escribe en la tabla, y la unión la hace el parser desde el Stream, así no
 * importa si el PDF llega antes o después del XML. Escribir dos veces lo mismo
 * (el agente reintenta, o el ERP regenera el PDF) es inofensivo.
 */
async function handleInvoicePdfText(tenantId: string, port: string, ticketId: string, text: Buffer): Promise<APIGatewayProxyResult> {
  const result = parseInvoicePdfText(text.toString("utf-8"));
  if (result.kind === "invalid") {
    return { statusCode: 400, body: JSON.stringify({ error: `PDF de factura inválido: ${result.reason}` }) };
  }
  if (result.kind === "ignored") {
    console.log(`[ingest] PDF ignorado: tenant=${tenantId} port=${port} motivo=${result.reason}`);
    return { statusCode: 202, body: JSON.stringify({ ticketId, ignored: true }) };
  }

  const hash = ublDedupHash(result.issuerId, result.documentNumber);
  const now = new Date();
  const record: SellerRecord & Record<string, unknown> = {
    ...sellerKey(tenantId, hash),
    tenantId,
    documentNumber: result.documentNumber,
    issuerId: result.issuerId,
    sellerId: result.sellerId,
    sellerName: result.sellerName,
    createdAt: now.toISOString(),
    ttl: Math.floor(now.getTime() / 1000) + DEDUP_UBL_WINDOW_SECONDS,
  };
  await ddb.send(new PutCommand({ TableName: TICKETS_TABLE, Item: record }));
  console.log(`[ingest] vendedor de factura registrado: tenant=${tenantId} port=${port} documento=${result.documentNumber}`);
  return { statusCode: 202, body: JSON.stringify({ ticketId, seller: true }) };
}

export async function handler(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const apiKeyId = event.requestContext.identity?.apiKeyId;
  if (!apiKeyId) {
    return { statusCode: 403, body: JSON.stringify({ error: "falta API key" }) };
  }

  const resolved = await resolveTenantId(apiKeyId);
  if (!resolved) {
    return { statusCode: 403, body: JSON.stringify({ error: "API key no asociada a ningún tenant" }) };
  }
  if (resolved.blocked) {
    return { statusCode: 403, body: JSON.stringify({ error: "tenant bloqueado" }) };
  }
  const { tenantId, agentId } = resolved;

  let body: unknown;
  try {
    body = event.body ? JSON.parse(event.body) : null;
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: "body inválido, se esperaba JSON" }) };
  }

  const validation = validateBody(body);
  if (!validation.ok) {
    return { statusCode: 400, body: JSON.stringify({ error: validation.error }) };
  }
  const validBody = validation.value;

  // El ticketId lo genera el AGENTE, no acá — así un reintento (el agente
  // no sabe si un fallo de red pasó antes o después de que el servidor
  // procesara el pedido) manda el mismo id, y la escritura condicional de
  // abajo lo detecta como duplicado en vez de crear un ticket nuevo.
  const { ticketId } = validBody;

  // El PDF de una factura no es un ticket: solo aporta el vendedor de una factura
  // que llega por su XML. Se resuelve aparte y no toca S3 ni la cola de parseo.
  // La NOTA CRÉDITO sí es un documento que cambia las ventas: además de dejar su vendedor
  // (por si su XML llega antes que el PDF), se guarda como ticket (`pdfnote`).
  let noteIdentity: { documentNumber: string; issuerId: string } | undefined;
  if (validBody.rawKind === "pdftext") {
    const pdfText = (validBody.rawContent as Buffer).toString("utf-8");
    if (!isCreditNotePdfText(pdfText)) {
      return handleInvoicePdfText(tenantId, validBody.port, ticketId, validBody.rawContent as Buffer);
    }
    const sellerResult = await handleInvoicePdfText(tenantId, validBody.port, ticketId, validBody.rawContent as Buffer);
    if (sellerResult.statusCode !== 202) return sellerResult;
    const identity = parseInvoicePdfText(pdfText);
    if (identity.kind !== "invoice") return sellerResult;
    noteIdentity = { documentNumber: identity.documentNumber, issuerId: identity.issuerId };
  }
  const rawKind: TicketRawKind = validBody.rawKind === "pdftext" ? "pdfnote" : validBody.rawKind;
  const rawS3Key = `tenants/${tenantId}/${ticketId}.${RAW_EXTENSION[rawKind]}`;

  // Una factura electrónica se identifica por número + emisor (ver
  // DEDUP_UBL_WINDOW_SECONDS). Se lee acá, antes de escribir nada, para
  // devolver un 400 claro si el XML no sirve y para no crear tickets de
  // documentos que no son ventas (compras / documentos soporte, notas).
  let dedupHash: string;
  let dedupTtlSeconds = DEDUP_WINDOW_SECONDS;
  if (rawKind === "ubl") {
    const identity = readUblIdentity(decodeXmlBytes(validBody.rawContent as Buffer));
    if ("error" in identity) {
      return { statusCode: 400, body: JSON.stringify({ error: `XML de factura inválido: ${identity.error}` }) };
    }
    // Una nota crédito de venta corrige una venta: se acepta (el parser la guarda en negativo).
    // Un documento soporte o su nota de ajuste (tipo 95) es una compra: se ignora.
    if (!isSaleDocument(identity)) {
      console.log(
        `[ingest] documento ignorado, no es una venta: tenant=${tenantId} port=${validBody.port} ` +
          `documento=${identity.documentNumber} tipo=${identity.typeCode ?? "ausente"}`,
      );
      return { statusCode: 202, body: JSON.stringify({ ticketId, ignored: true }) };
    }
    dedupHash = ublDedupHash(identity.issuerId, identity.documentNumber);
    dedupTtlSeconds = DEDUP_UBL_WINDOW_SECONDS;
  } else if (rawKind === "pdfnote" && noteIdentity) {
    // Misma huella que el XML de la misma nota: llegue primero el XML o el PDF, solo se registra una.
    dedupHash = ublDedupHash(noteIdentity.issuerId, noteIdentity.documentNumber);
    dedupTtlSeconds = DEDUP_UBL_WINDOW_SECONDS;
  } else {
    // Hash sobre agente + puerto + contenido crudo: dos tickets del mismo puerto
    // de un mismo agente con bytes idénticos dentro de la ventana son, en la
    // práctica, el mismo envío duplicado (ver comentario de
    // DEDUP_WINDOW_SECONDS), no dos ventas que coincidieron. El agente entra en
    // la huella porque dos cajas del mismo negocio pueden tener el mismo nombre
    // de puerto (COM3, o la misma impresora) y emitir un ticket idéntico: sin
    // él, la segunda se descartaría como duplicado de la primera. Con la
    // api-key compartida del tenant no hay agente (`agentId` vacío). El tipo
    // (texto / ESC-POS) también entra: los mismos bytes como texto y como
    // ESC-POS no son el mismo envío.
    dedupHash = contentFingerprint(
      rawKind,
      agentId ?? "",
      validBody.port,
      rawKind === "escpos" ? (validBody.rawContent as Buffer) : Buffer.from(validBody.rawContent as string, "utf-8"),
    );
  }

  // Escritura condicional = "primero en llegar gana"; quien pierde la carrera
  // se descarta sin tocar S3 ni la tabla de tickets.
  const nowSeconds = Math.floor(Date.now() / 1000);
  // La fecha con la que se registra el ticket. `capturedAt` forma parte de su
  // clave en DynamoDB, así que un reintento tiene que reusar la del primer
  // intento aunque el agente mande otra (p. ej. si cambió la fecha de
  // modificación del XML): con otra fecha sería otra clave y un segundo registro
  // de la misma venta. Se guarda en el marcador y se recupera en el reintento.
  let capturedAt = validBody.capturedAt;
  try {
    await ddb.send(
      new PutCommand({
        TableName: TICKETS_TABLE,
        Item: {
          ...dedupKey(tenantId, dedupHash),
          ticketId,
          capturedAt: validBody.capturedAt,
          createdAt: new Date().toISOString(),
          ttl: nowSeconds + dedupTtlSeconds,
        },
        // DynamoDB borra los ítems vencidos por TTL en segundo plano y puede
        // tardar días: un marcador vencido que sigue en la tabla no cuenta. Sin
        // comprobar `ttl` acá, la ventana de 5 minutos dependería de ese borrado
        // y el mismo contenido llegado días después se descartaría. (`ttl` es
        // palabra reservada de DynamoDB, de ahí el alias.)
        ConditionExpression: "attribute_not_exists(pk) OR #ttl < :now",
        ExpressionAttributeNames: { "#ttl": "ttl" },
        ExpressionAttributeValues: { ":now": nowSeconds },
        // Si el marcador ya existe, DynamoDB devuelve su contenido dentro del propio
        // error: así se sabe de quién es sin una lectura aparte (este Lambda solo
        // tiene permiso de escritura sobre la tabla).
        ReturnValuesOnConditionCheckFailure: "ALL_OLD",
      }),
    );
  } catch (err) {
    if (!(err instanceof ConditionalCheckFailedException)) {
      throw err;
    }
    // Un fallo transitorio de S3 (o del PutCommand del ticket) más abajo deja el
    // marcador escrito sin ticket: el reintento del agente (mismo ticketId)
    // chocaría con su propio marcador y se descartaría como duplicado, y el
    // agente da por enviado cualquier 2xx — el ticket se perdería. Con UBL el
    // marcador dura 400 días; con texto/ESC-POS, la ventana de
    // DEDUP_WINDOW_SECONDS. Si el marcador es de este mismo ticketId es un
    // reintento, no un duplicado, y se sigue — S3 y el ticket son idempotentes.
    // Un reenvío de Loggro (mismo contenido, job nuevo) trae otro ticketId, así
    // que sigue descartándose.
    const existing = err.Item ? (unmarshall(err.Item) as { ticketId?: string; capturedAt?: string }) : undefined;
    const isOwnRetry = existing?.ticketId === ticketId;
    if (!isOwnRetry) {
      console.log(
        `[ingest] ticket duplicado descartado (mismo contenido en los últimos ${dedupTtlSeconds}s): ` +
          `tenant=${tenantId} port=${validBody.port} ticketId=${ticketId}`,
      );
      return { statusCode: 202, body: JSON.stringify({ ticketId, duplicate: true }) };
    }
    // Los marcadores escritos antes de guardar `capturedAt` no lo traen: ahí se
    // queda la del envío. Un valor con forma inválida tampoco se usa.
    if (typeof existing?.capturedAt === "string" && ISO_8601_PATTERN.test(existing.capturedAt)) {
      capturedAt = existing.capturedAt;
    }
  }

  // Re-subir el mismo contenido a la misma key en un reintento es
  // inofensivo (sobreescribe con bytes idénticos), así que esto no
  // necesita protección adicional de idempotencia.
  await s3.send(
    new PutObjectCommand({
      Bucket: RAW_BUCKET,
      Key: rawS3Key,
      Body: validBody.rawContent,
      ContentType: RAW_CONTENT_TYPE[rawKind],
    }),
  );

  const record: TicketRecord & Record<string, unknown> = {
    tenantId,
    ticketId,
    port: validBody.port,
    agentId,
    capturedAt,
    status: "pending",
    rawS3Key,
    rawKind,
    ...ticketKey(tenantId, capturedAt, ticketId),
    ...ticketStatusGsiKey(tenantId, "pending", capturedAt),
  };

  try {
    await ddb.send(
      new PutCommand({
        TableName: TICKETS_TABLE,
        Item: record,
        ConditionExpression: "attribute_not_exists(pk)",
      }),
    );
  } catch (err) {
    if (!(err instanceof ConditionalCheckFailedException)) {
      throw err;
    }
    // Ya existe un ticket con este id — es un reintento del agente sobre
    // algo que el servidor ya había registrado. No hay nada más que hacer:
    // el Stream de la tabla ya disparó (o está por disparar) el parseo a
    // partir de la escritura original, así que no hace falta reencolar
    // nada — a diferencia de una cola SQS aparte, acá no hay un paso
    // intermedio que pueda haber fallado por separado.
  }

  return { statusCode: 202, body: JSON.stringify({ ticketId }) };
}
