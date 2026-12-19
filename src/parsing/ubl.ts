import { createHash } from "node:crypto";

import { child, children, parseXml, pathTo, textOf, XmlNode, XmlParseError } from "./xmlLite.js";
import type { ParsedItem, ParsedTicket } from "./types.js";

/**
 * Facturas electrónicas de la DIAN (UBL 2.1) como fuente de ventas — el
 * camino de los negocios cuyo ERP deja el XML de cada factura en una carpeta
 * (caso Alamo, UNO/Siesa) en vez de imprimir un ticket. Es determinístico: no
 * pasa por OCR ni por Bedrock, así que un XML de venta bien formado llega
 * directo a `parsed`.
 */

/**
 * `InvoiceTypeCode` de los documentos que son una venta: 01 factura de venta,
 * 02 exportación, 03 contingencia, 04 contingencia DIAN. El 05 es
 * "documento soporte" (una COMPRA a un no obligado a facturar, donde el
 * negocio figura como cliente) y no debe contarse como ingreso.
 */
export const SALE_TYPE_CODES: ReadonlySet<string> = new Set(["01", "02", "03", "04"]);

/**
 * `CreditNoteTypeCode` 95 = "nota de ajuste al documento soporte" (prefijo DC en
 * el ERP de Alamo): corrige una COMPRA, no una venta. Las notas crédito de venta
 * (NE) llevan 91. Si se contara, restaría de las ventas (DC88 restó 380 M en
 * noviembre de 2026).
 */
export const SUPPORT_ADJUSTMENT_TYPE_CODE = "95";

/** ¿El documento identificado es una venta o una corrección de venta (y no una compra / ajuste de compra)? */
export function isSaleDocument(identity: Pick<UblIdentity, "kind" | "typeCode">): boolean {
  if (identity.kind === "credit_note") return identity.typeCode !== SUPPORT_ADJUSTMENT_TYPE_CODE;
  return identity.typeCode !== undefined && SALE_TYPE_CODES.has(identity.typeCode);
}

/** Los XML de factura salen en UTC-5 (Colombia) cuando no traen hora. */
const DEFAULT_OFFSET = "-05:00";
const TOLERANCE_ABS = 1;

export type UblResult =
  | { kind: "sale"; ticket: ParsedTicket }
  | { kind: "not-sale"; reason: string }
  | { kind: "invalid"; reason: string };

export interface UblIdentity {
  /** `cbc:ID` — el número de la factura (ej. "FVA38267"). */
  documentNumber: string;
  /** NIT de quien emite; junto con el número identifica el documento de forma única. */
  issuerId: string;
  typeCode: string | undefined;
  /** `credit_note` si la raíz es `CreditNote` (se resta de las ventas); `invoice` en cualquier otro caso. */
  kind: "invoice" | "credit_note";
  /** Solo notas crédito: número de la factura que corrige (`BillingReference`), si lo trae. */
  referencedDocument?: string;
}

/**
 * Huella de una factura por su número y su emisor. Es la clave del marcador de
 * duplicados de `ingest` (`DEDUP#`) y del vendedor leído del PDF (`SELLER#`):
 * los tres tienen que calcularla igual para encontrarse.
 */
export function ublDedupHash(issuerId: string, documentNumber: string): string {
  return createHash("sha256").update(`ubl\n${issuerId}\n${documentNumber}`, "utf-8").digest("hex");
}

/**
 * Los bytes de un XML pueden venir en UTF-8 válido o, según la herramienta
 * que lo exportó, en Windows-1252 aunque declaren UTF-8. Se intenta estricto y
 * se cae a Windows-1252 antes que perder todos los acentos.
 */
export function decodeXmlBytes(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

function parseDocument(xml: string): XmlNode | { error: string } {
  try {
    return parseXml(xml);
  } catch (err) {
    if (err instanceof XmlParseError) return { error: err.message };
    throw err;
  }
}

function isError(value: XmlNode | { error: string }): value is { error: string } {
  return "error" in value;
}

function amount(node: XmlNode | undefined): number | undefined {
  const raw = textOf(node);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function partyId(party: XmlNode | undefined): string | undefined {
  return (
    textOf(pathTo(party, "Party", "PartyTaxScheme", "CompanyID")) ??
    textOf(pathTo(party, "Party", "PartyLegalEntity", "CompanyID"))
  );
}

/** Texto sin espacios de más, o `undefined` si queda vacío. Los ERP rellenan campos opcionales con blancos. */
function cleanText(value: string | undefined, maxLength: number): string | undefined {
  const text = value?.replace(/\s+/g, " ").trim();
  return text ? text.slice(0, maxLength) : undefined;
}

/**
 * Quién compró. Se guardan solo el nombre y el documento: la dirección y los
 * contactos del comprador (a menudo una persona natural) se dejan en el XML
 * original y no se copian a la base ni a la analítica.
 */
function readCustomer(root: XmlNode): { customerName?: string; customerId?: string } {
  const party = child(root, "AccountingCustomerParty");
  const name =
    textOf(pathTo(party, "Party", "PartyLegalEntity", "RegistrationName")) ??
    textOf(pathTo(party, "Party", "PartyTaxScheme", "RegistrationName")) ??
    textOf(pathTo(party, "Party", "PartyName", "Name"));
  const id =
    textOf(pathTo(party, "Party", "PartyLegalEntity", "CompanyID")) ??
    textOf(pathTo(party, "Party", "PartyTaxScheme", "CompanyID")) ??
    textOf(pathTo(party, "Party", "PartyIdentification", "ID"));
  const out: { customerName?: string; customerId?: string } = {};
  const customerName = cleanText(name, 200);
  const customerId = cleanText(id, 40);
  if (customerName) out.customerName = customerName;
  if (customerId) out.customerId = customerId;
  return out;
}

/**
 * Fecha límite de pago. `PaymentMeans/PaymentDueDate` es la que el ERP de
 * Alamo usa de verdad; `cbc:DueDate` es el respaldo. La "fecha de entrega" del
 * XML (`Delivery/ActualDeliveryDate`) NO se lee: en las facturas de Alamo
 * siempre es la emisión + 9 días, un valor por defecto del ERP.
 */
function readPaymentDueDate(root: XmlNode): string | undefined {
  const raw = textOf(pathTo(root, "PaymentMeans", "PaymentDueDate")) ?? textOf(child(root, "DueDate"));
  return raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : undefined;
}

/** Número de documento y emisor, sin interpretar montos — lo usa `ingest` para no registrar dos veces una misma factura. */
export function readUblIdentity(xml: string): UblIdentity | { error: string } {
  const root = parseDocument(xml);
  if (isError(root)) return root;
  const documentNumber = textOf(child(root, "ID"));
  const issuerId = partyId(child(root, "AccountingSupplierParty"));
  if (!documentNumber) return { error: "el XML no trae el número de documento (cbc:ID)" };
  if (!issuerId) return { error: "el XML no trae el NIT del emisor" };
  const kind = root.name === "CreditNote" ? "credit_note" : "invoice";
  const identity: UblIdentity = {
    documentNumber,
    issuerId,
    typeCode: textOf(child(root, "InvoiceTypeCode")) ?? textOf(child(root, "CreditNoteTypeCode")),
    kind,
  };
  const referencedDocument = kind === "credit_note" ? readReferencedDocument(root) : undefined;
  if (referencedDocument) identity.referencedDocument = referencedDocument;
  return identity;
}

/**
 * Número de la factura que corrige una nota crédito. La DIAN lo pide en
 * `BillingReference/InvoiceDocumentReference/ID`; si el ERP trae varias
 * referencias se toma la primera. `cbc:UUID` (el CUFE) no se usa: el vendedor
 * y los duplicados se encuentran por número de documento.
 */
function readReferencedDocument(root: XmlNode): string | undefined {
  for (const reference of children(root, "BillingReference")) {
    const id = cleanText(textOf(pathTo(reference, "InvoiceDocumentReference", "ID")), 80);
    if (id) return id;
  }
  return undefined;
}

function toIsoTimestamp(issueDate: string, issueTime: string | undefined): string | undefined {
  const time = issueTime ?? `00:00:00${DEFAULT_OFFSET}`;
  const hasOffset = /(Z|[+-]\d{2}:\d{2})$/.test(time);
  const parsed = new Date(`${issueDate}T${time}${hasOffset ? "" : DEFAULT_OFFSET}`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseLine(line: XmlNode, quantityTag: string): ParsedItem | { error: string } {
  const description = textOf(pathTo(line, "Item", "Description")) ?? textOf(pathTo(line, "Item", "Name"));
  const quantity = amount(child(line, quantityTag));
  const subtotal = amount(child(line, "LineExtensionAmount"));
  if (!description) return { error: "una línea de la factura no tiene descripción" };
  if (quantity === undefined || quantity <= 0) return { error: `cantidad inválida en "${description}"` };
  if (subtotal === undefined || subtotal < 0) return { error: `importe inválido en "${description}"` };

  // El ERP de Alamo declara `PriceAmount` por la cantidad completa de la línea
  // junto con un `BaseQuantity` igual a la cantidad, así que el precio
  // unitario "por la norma" (precio / base) no cierra con el importe. Se
  // prefiere el precio declarado cuando reproduce el importe y, si no, se
  // deriva del propio importe — que es lo que se cobra.
  const price = amount(pathTo(line, "Price", "PriceAmount"));
  const unitPrice = price !== undefined && Math.abs(price * quantity - subtotal) <= TOLERANCE_ABS ? price : round2(subtotal / quantity);
  return { description, quantity, unitPrice, subtotal };
}

export function parseUblInvoice(xml: string): UblResult {
  const root = parseDocument(xml);
  if (isError(root)) return { kind: "invalid", reason: `XML inválido: ${root.error}` };

  if (root.name === "DebitNote") {
    return { kind: "not-sale", reason: "el documento es una nota débito (aún no se suman a las ventas)" };
  }
  if (root.name !== "Invoice" && root.name !== "CreditNote") {
    return { kind: "not-sale", reason: `el XML no es una factura (elemento raíz <${root.name}>)` };
  }
  // Una nota crédito corrige una venta ya emitida (devolución, anulación, rebaja):
  // se guarda con los montos en NEGATIVO para que cualquier suma ya quede neta.
  const isCreditNote = root.name === "CreditNote";
  const sign = isCreditNote ? -1 : 1;

  if (isCreditNote) {
    if (textOf(child(root, "CreditNoteTypeCode")) === SUPPORT_ADJUSTMENT_TYPE_CODE) {
      return { kind: "not-sale", reason: "el documento es un ajuste a un documento soporte (una compra del negocio), no una nota crédito de venta" };
    }
  } else {
    const typeCode = textOf(child(root, "InvoiceTypeCode"));
    if (typeCode === "05") {
      return { kind: "not-sale", reason: "el documento es un documento soporte (una compra del negocio), no una venta" };
    }
    if (!typeCode || !SALE_TYPE_CODES.has(typeCode)) {
      return { kind: "not-sale", reason: `tipo de documento no soportado como venta (InvoiceTypeCode ${typeCode ?? "ausente"})` };
    }
  }
  const what = isCreditNote ? "la nota crédito" : "la factura";

  const documentNumber = textOf(child(root, "ID"));
  const issueDate = textOf(child(root, "IssueDate"));
  if (!documentNumber) return { kind: "invalid", reason: `${what} no trae número (cbc:ID)` };
  if (!issueDate) return { kind: "invalid", reason: `${what} no trae fecha de emisión` };
  const timestamp = toIsoTimestamp(issueDate, textOf(child(root, "IssueTime")));
  if (!timestamp) return { kind: "invalid", reason: `fecha de emisión inválida (${issueDate})` };

  const items: ParsedItem[] = [];
  for (const line of children(root, isCreditNote ? "CreditNoteLine" : "InvoiceLine")) {
    const item = parseLine(line, isCreditNote ? "CreditedQuantity" : "InvoicedQuantity");
    if ("error" in item) return { kind: "invalid", reason: item.error };
    items.push(item);
  }
  if (items.length === 0) return { kind: "invalid", reason: `${what} no tiene líneas` };

  const totals = child(root, "LegalMonetaryTotal");
  const lineExtension = amount(child(totals, "LineExtensionAmount"));
  const payable = amount(child(totals, "PayableAmount"));
  if (lineExtension === undefined || payable === undefined) {
    return { kind: "invalid", reason: "la factura no trae LegalMonetaryTotal (importe de líneas / total a pagar)" };
  }
  const discount = amount(child(totals, "AllowanceTotalAmount")) ?? 0;
  const charge = amount(child(totals, "ChargeTotalAmount")) ?? 0;
  const prepaid = amount(child(totals, "PrepaidAmount")) ?? 0;

  // Solo los `TaxTotal` del documento: los de cada línea repiten el mismo
  // impuesto y sumarlos lo contaría dos veces. Estas facturas de agua tratada
  // no traen ninguno (IVA excluido), y eso es un 0, no un error.
  const tax = children(root, "TaxTotal").reduce((sum, node) => sum + (amount(child(node, "TaxAmount")) ?? 0), 0);

  const itemsSum = items.reduce((sum, item) => sum + item.subtotal, 0);
  if (Math.abs(itemsSum - lineExtension) > TOLERANCE_ABS) {
    return { kind: "invalid", reason: `las líneas suman ${itemsSum} pero la factura declara ${lineExtension}` };
  }
  const expectedPayable = lineExtension - discount + charge + tax - prepaid;
  if (Math.abs(payable - expectedPayable) > TOLERANCE_ABS) {
    return {
      kind: "invalid",
      reason: `el total a pagar (${payable}) no cierra con líneas − descuento + cargos + impuesto − anticipos (${expectedPayable})`,
    };
  }
  if (charge !== 0) {
    // No hay dónde registrar un cargo sin que los números dejen de cerrar contra los ítems.
    return { kind: "invalid", reason: `la factura trae cargos (${charge}) que todavía no se interpretan` };
  }

  const ticket: ParsedTicket = {
    // El precio unitario queda positivo: lo negativo es la cantidad y el importe.
    items: isCreditNote ? items.map((item) => ({ ...item, quantity: -item.quantity, subtotal: -item.subtotal })) : items,
    // La venta es lo facturado, antes de descontar anticipos ya cobrados.
    total: round2(sign * (payable + prepaid)),
    timestamp,
    documentNumber,
    docType: isCreditNote ? "credit_note" : "sale",
    ...readCustomer(root),
  };
  if (isCreditNote) {
    const referencedDocument = readReferencedDocument(root);
    if (referencedDocument) ticket.referencedDocument = referencedDocument;
  }
  const purchaseOrder = cleanText(textOf(pathTo(root, "OrderReference", "ID")), 80);
  if (purchaseOrder) ticket.purchaseOrder = purchaseOrder;
  const paymentDueDate = readPaymentDueDate(root);
  if (paymentDueDate) ticket.paymentDueDate = paymentDueDate;
  if (discount > 0) ticket.discount = sign * discount;
  if (tax > 0) ticket.tax = sign * tax;
  return { kind: "sale", ticket };
}
