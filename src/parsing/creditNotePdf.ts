import type { ParsedItem, ParsedTicket } from "./types.js";

/**
 * Nota crédito de una factura electrónica leída del TEXTO de su PDF (el que
 * imprime UNO/Siesa: "Nota Credito de la Factura Electronica de Venta").
 *
 * Existe porque el ERP de Alamo deja el XML de las facturas y de los documentos
 * soporte en la carpeta de captura, pero no hay evidencia de que deje el de las
 * notas: el PDF sí está siempre y trae todo — número (`Nt_CRD`), la factura que
 * corrige, cliente, vendedor, ítems y totales. Los montos salen validados contra
 * los totales impresos: si no cierran, la nota queda `failed` con el motivo.
 *
 * Igual que con las facturas, el agente sube solo el texto (una línea por
 * renglón impreso) y el diseño se interpreta acá, para poder corregirlo sin
 * reinstalar el agente.
 */

/** `issuerId`: el NIT del emisor, con el que se calcula la huella (`ublDedupHash`) igual que para una factura. */
export type CreditNotePdfResult = { kind: "credit_note"; ticket: ParsedTicket; issuerId: string } | { kind: "invalid"; reason: string };

const TOLERANCE_ABS = 1;
/** Hora de Colombia (UTC-5, sin horario de verano): la nota no imprime zona. */
const BOGOTA_OFFSET = "-05:00";

const MONTHS: Record<string, string> = {
  ENE: "01", FEB: "02", MAR: "03", ABR: "04", MAY: "05", JUN: "06",
  JUL: "07", AGO: "08", SEP: "09", OCT: "10", NOV: "11", DIC: "12",
  // El ERP imprime el mes en español; se aceptan también las abreviaturas en inglés.
  JAN: "01", APR: "04", AUG: "08", DEC: "12",
};

const NUMBER = String.raw`[\d,]+(?:\.\d+)?`;
// |0001 000064   AGUA TRATADA 5 LITROS OMI   001-03   1,428.000 UND 45   3,142.00   0.00   4,486,776.00   0.00 |
const ITEM_ROW = new RegExp(
  String.raw`^\|\s*\d{4}\s+\S+\s+(.+?)\s+\d{3}-\d{2}\s+(${NUMBER})\s+[A-Za-z]{1,4}\s+\d+\s+(${NUMBER})\s+(${NUMBER})\s+(${NUMBER})\s+${NUMBER}\s*\|?\s*$`,
);

/** ¿El texto es una nota crédito de una factura electrónica? (el título que imprime el ERP) */
export function isCreditNotePdfText(text: string): boolean {
  return /Nota\s+Credito\s+de\s+la\s+Factura/i.test(text);
}

function num(raw: string): number {
  return Number(raw.replaceAll(",", ""));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** `2026-NOV-06 02:05 PM` -> instante ISO (hora de Colombia). */
function parseNoteDate(text: string): string | undefined {
  const match = /Fecha\s*:\s*(\d{4})-([A-Za-z]{3})-(\d{2})\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(text);
  if (!match) return undefined;
  const month = MONTHS[match[2].toUpperCase()];
  if (!month) return undefined;
  let hour = Number(match[4]) % 12;
  if (match[6].toUpperCase() === "PM") hour += 12;
  const parsed = new Date(`${match[1]}-${month}-${match[3]}T${String(hour).padStart(2, "0")}:${match[5]}:00${BOGOTA_OFFSET}`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

export function parseCreditNotePdfText(text: string): CreditNotePdfResult {
  if (!isCreditNotePdfText(text)) return { kind: "invalid", reason: "el texto no es una nota crédito" };

  const documentNumber = /Nt_CRD\s*:\s*([A-Z]{1,6}\d+)/i.exec(text)?.[1];
  if (!documentNumber) return { kind: "invalid", reason: "no trae el número de nota crédito" };

  const timestamp = parseNoteDate(text);
  if (!timestamp) return { kind: "invalid", reason: "no trae la fecha de la nota" };

  // Lo que está antes de "Cliente:" es el encabezado del emisor; buscar el NIT en todo
  // el texto tomaría el del cliente si el del encabezado faltara.
  const header = text.split(/Cliente\s*:/i)[0];
  const issuerId = /NIT\.?\s*:\s*([\d.]+)\s*-\s*\d/.exec(header)?.[1]?.replace(/\./g, "");
  if (!issuerId) return { kind: "invalid", reason: "no trae el NIT del emisor" };

  const referencedDocument = /Factura\s*:\s*([A-Z]{1,6}\d+)/.exec(text)?.[1];

  const seller = /Vendedor\s*:\s*([\w.-]+)[ \t]+([^|\n]*?)[ \t]*(?:\||$)/m.exec(text);
  const sellerId = seller ? collapse(seller[1]).slice(0, 40) : "";
  const sellerName = seller ? collapse(seller[2]).slice(0, 120) : "";

  // Cliente: nombre hasta la columna "Factura :" y su código (el NIT sin dígito de verificación).
  const customerName = /Cliente\s*:\s*(.+?)\s{2,}/.exec(text)?.[1];
  const customerId = /Codigo\s*:\s*(\d+)/.exec(text)?.[1];

  const items: ParsedItem[] = [];
  for (const line of text.split("\n")) {
    const row = ITEM_ROW.exec(line);
    if (!row) continue;
    const quantity = num(row[2]);
    const price = num(row[3]);
    const subtotal = num(row[5]);
    const description = collapse(row[1]);
    if (!(quantity > 0) || !(subtotal >= 0)) return { kind: "invalid", reason: `línea inválida en "${description}"` };
    // El precio impreso se prefiere cuando reproduce el importe; si no, se deriva de él.
    const unitPrice = Math.abs(price * quantity - subtotal) <= TOLERANCE_ABS ? price : round2(subtotal / quantity);
    items.push({ description, quantity, unitPrice, subtotal });
  }
  if (items.length === 0) return { kind: "invalid", reason: "la nota no tiene líneas legibles" };

  // La fila de totales: TOTAL_BRUTO | DSCTO x LINEA | DSCTO_GLOBAL | SUB-TOTAL | VALOR_IMPUESTOS | T O T A L
  const lines = text.split("\n");
  const headerAt = lines.findIndex((l) => /TOTAL_BRUTO/.test(l) && /T O T A L/.test(l));
  const totalsRow = headerAt >= 0 ? lines[headerAt + 1] : undefined;
  const totals = totalsRow ? [...totalsRow.matchAll(new RegExp(NUMBER, "g"))].map((m) => num(m[0])) : [];
  if (totals.length !== 6) return { kind: "invalid", reason: "no se pudo leer la fila de totales de la nota" };
  const [gross, lineDiscount, globalDiscount, subTotal, tax, total] = totals;

  const itemsSum = round2(items.reduce((sum, item) => sum + item.subtotal, 0));
  if (Math.abs(itemsSum - gross) > TOLERANCE_ABS) {
    return { kind: "invalid", reason: `las líneas suman ${itemsSum} pero la nota declara un bruto de ${gross}` };
  }
  const discount = round2(lineDiscount + globalDiscount);
  // El total cierra como bruto − descuentos + impuesto; si el ERP ya descontó el de línea en
  // el importe de cada renglón, solo se resta el global. Cualquier otra cosa no se adivina.
  const closes = (d: number): boolean => Math.abs(gross - d + tax - total) <= TOLERANCE_ABS;
  let appliedDiscount: number;
  if (closes(discount)) appliedDiscount = discount;
  else if (closes(globalDiscount)) appliedDiscount = globalDiscount;
  else return { kind: "invalid", reason: `el total (${total}) no cierra con bruto − descuentos + impuesto (${round2(gross - discount + tax)})` };
  if (Math.abs(subTotal - (gross - appliedDiscount)) > TOLERANCE_ABS && Math.abs(subTotal - gross) > TOLERANCE_ABS) {
    return { kind: "invalid", reason: `el subtotal impreso (${subTotal}) no cuadra con el bruto (${gross})` };
  }

  // Una nota crédito resta: todo va en negativo (el precio unitario queda positivo).
  const ticket: ParsedTicket = {
    items: items.map((item) => ({ ...item, quantity: -item.quantity, subtotal: -item.subtotal })),
    total: -total,
    timestamp,
    documentNumber,
    docType: "credit_note",
  };
  if (referencedDocument) ticket.referencedDocument = referencedDocument;
  if (customerName) ticket.customerName = collapse(customerName).slice(0, 200);
  if (customerId) ticket.customerId = customerId.slice(0, 40);
  if (sellerId && sellerName) {
    ticket.sellerId = sellerId;
    ticket.sellerName = sellerName;
  }
  if (appliedDiscount > 0) ticket.discount = -appliedDiscount;
  if (tax > 0) ticket.tax = -tax;
  return { kind: "credit_note", ticket, issuerId };
}
