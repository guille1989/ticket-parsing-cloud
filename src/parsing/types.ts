export interface ParsedItem {
  description: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  voided?: boolean;
}

/**
 * Qué representa el documento. `sale` y `credit_note` (nota crédito: resta de
 * las ventas, con montos negativos) se capturan; `purchase` (documento soporte)
 * sigue reservado y se descarta. Ausente = `sale`: todo lo capturado antes de
 * este campo (y todo ticket de impresora) es una venta.
 */
export type DocumentType = "sale" | "purchase" | "credit_note";

export interface ParsedTicket {
  items: ParsedItem[];
  discount?: number;
  tip?: number;
  /**
   * Impuesto (IVA) total del ticket, si figura desglosado. En las facturas
   * colombianas los ítems suelen mostrarse a precio base (sin IVA) y el
   * "VALOR A PAGAR" ya lo incluye — `tax` cierra esa diferencia para el
   * chequeo de coherencia. Ausente = el ticket no desglosa impuesto (o los
   * ítems ya vienen con IVA incluido).
   */
  tax?: number;
  /**
   * Base gravable total de la sección de impuestos, tal como está impresa
   * (columna "Base"). No se persiste: sirve solo para verificar lo leído —
   * en una factura colombiana Base + Impuesto es la parte gravada del VALOR
   * A PAGAR (todo, salvo productos exentos), y es un número independiente de
   * los ítems y del total (ver `taxSection.ts`).
   */
  taxBase?: number;
  total: number;
  timestamp: string; // ISO 8601
  /** Solo facturas electrónicas (UBL): el número de documento, ej. "FVA38267". */
  documentNumber?: string;
  /** Ver `DocumentType`. */
  docType?: DocumentType;
  /**
   * Solo notas crédito: número de la factura que corrigen (ej. "FVA38091"). Una
   * nota crédito se guarda con total, importes y cantidades en negativo.
   */
  referencedDocument?: string;
  /** Solo facturas electrónicas: razón social (o nombre) del comprador. */
  customerName?: string;
  /** Solo facturas electrónicas: NIT o cédula del comprador. */
  customerId?: string;
  /** Solo facturas electrónicas: número de la orden de compra del cliente, si la factura la cita. */
  purchaseOrder?: string;
  /** Solo facturas electrónicas: fecha límite de pago, `YYYY-MM-DD`. */
  paymentDueDate?: string;
  /**
   * Solo facturas electrónicas con PDF: a quién se le paga la comisión de la
   * venta (documento y nombre, tal como los imprime el ERP). No viene en el XML
   * — se toma del PDF (`parsing/invoicePdf.ts`). Cuando vende la propia empresa
   * son su NIT y su razón social: venta directa, sin comisionista.
   */
  sellerId?: string;
  sellerName?: string;
  /**
   * Con qué pagó el cliente ("Medio de pago" del ticket), normalizado a un
   * conjunto cerrado (ver `PAYMENT_METHODS` en `bedrockShared.ts`) para que se
   * pueda agrupar. Ausente = el ticket no lo trae o no se pudo leer.
   */
  paymentMethod?: string;
}

export interface TicketParser {
  id: string;
  parse(rawText: string): ParsedTicket | null;
}
