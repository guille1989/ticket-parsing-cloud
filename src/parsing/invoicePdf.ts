/**
 * Datos de la factura que SOLO están en el PDF que imprime el ERP (UNO/Siesa) y
 * no en el XML de la DIAN. Hoy: el vendedor — la persona a la que se le paga la
 * comisión — con su documento y su nombre. Cuando la venta la hace la propia
 * empresa el ERP imprime el NIT y la razón social del emisor.
 *
 * El agente lee el PDF y sube solo su texto (una línea por renglón impreso, de
 * arriba abajo); acá se interpreta. La lectura del PDF vive en el agente
 * (`print-capture-agent/src/capture/pdfText.ts`) y esta parte, que depende del
 * diseño de la factura, en la nube: si el ERP cambia el formato se corrige acá
 * sin reinstalar nada. El resto de la factura (cliente, ítems, montos) sale del
 * XML, que es exacto; los dos se unen por el número de factura (ver
 * `parser/handler.ts`).
 */

export type InvoicePdfResult =
  | { kind: "invoice"; documentNumber: string; issuerId: string; sellerId: string; sellerName: string }
  | { kind: "ignored"; reason: string }
  | { kind: "invalid"; reason: string };

const MAX_NAME_LENGTH = 120;
const MAX_ID_LENGTH = 40;

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function parseInvoicePdfText(text: string): InvoicePdfResult {
  // La nota crédito de una factura electrónica ("Nota Credito de la Factura
  // Electronica de Venta") imprime el mismo bloque de cliente y Vendedor, con su
  // número en "Nt_CRD: NE1845". Se trata igual que una factura: su vendedor se
  // une al ticket de la nota por ese número.
  const isCreditNote = /Nota\s+Credito\s+de\s+la\s+Factura/i.test(text);
  // Notas débito y documentos soporte llevan otro título y no son una venta.
  if (!isCreditNote && (!/FACTURA\s+ELECTRONICA\s+DE\s+VENTA/i.test(text) || /Nota\s+(Credito|Debito)/i.test(text))) {
    return { kind: "ignored", reason: "el documento no es una factura electrónica de venta" };
  }

  const documentNumber = isCreditNote
    ? /Nt_CRD\s*:\s*([A-Z]{1,6}\d+)/i.exec(text)?.[1]
    : /Numero\s*:\s*([A-Z]{1,6}\d+)/.exec(text)?.[1];
  if (!documentNumber) return { kind: "invalid", reason: `no trae el número de ${isCreditNote ? "nota crédito" : "factura"}` };

  // El NIT del emisor está en el encabezado, antes del bloque "Cliente": buscarlo
  // en todo el texto tomaría el del cliente si el del encabezado faltara, y el
  // vendedor quedaría unido a una factura que no es (o a ninguna).
  const header = text.split(/Cliente\s*:/i)[0];
  const issuerRaw = /NIT\.?\s*:\s*([\d.]+)\s*-\s*\d/.exec(header)?.[1];
  const issuerId = issuerRaw?.replace(/\./g, "");
  if (!issuerId) return { kind: "invalid", reason: "no trae el NIT del emisor" };

  const seller = /Vendedor\s*:\s*([\w.-]+)[ \t]+([^|\n]*?)[ \t]*(?:\||$)/m.exec(text);
  const sellerId = seller ? collapse(seller[1]).slice(0, MAX_ID_LENGTH) : "";
  const sellerName = seller ? collapse(seller[2]).slice(0, MAX_NAME_LENGTH) : "";
  if (!sellerId || !sellerName) return { kind: "invalid", reason: "no trae el vendedor" };

  return { kind: "invoice", documentNumber, issuerId, sellerId, sellerName };
}
