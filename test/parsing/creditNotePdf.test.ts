import { readFileSync } from "node:fs";
import { join } from "node:path";

import { isCreditNotePdfText, parseCreditNotePdfText } from "../../src/parsing/creditNotePdf";

/** Texto con la forma que sube el agente: notas reales de Alamo (NE1845, NE1846) con cliente y direcciones cambiados. */
function fixture(name: string): string {
  return readFileSync(join(process.cwd(), "fixtures", "ubl", name), "utf-8");
}

describe("parseCreditNotePdfText", () => {
  it("lee la NE1845: una línea, vendedor la propia empresa, factura FVA38512", () => {
    const result = parseCreditNotePdfText(fixture("nota-credito-NE1845.txt"));
    expect(result.kind).toBe("credit_note");
    if (result.kind !== "credit_note") return;

    expect(result.issuerId).toBe("900528724");
    expect(result.ticket).toEqual({
      items: [{ description: "AGUA TRATADA 5 LITROS OMI", quantity: -1428, unitPrice: 3142, subtotal: -4486776 }],
      total: -4486776,
      // 6-nov-2026 02:05 PM en Colombia (UTC-5).
      timestamp: "2026-11-06T19:05:00.000Z",
      documentNumber: "NE1845",
      docType: "credit_note",
      referencedDocument: "FVA38512",
      customerName: "CLIENTE DE PRUEBA UNO SAS",
      customerId: "900000001",
      sellerId: "900528724",
      sellerName: "INDUSTRIA ALIMENTICIA ALAMO SAS",
    });
  });

  it("lee la NE1846: tres líneas y un vendedor externo propio", () => {
    const result = parseCreditNotePdfText(fixture("nota-credito-NE1846.txt"));
    expect(result.kind).toBe("credit_note");
    if (result.kind !== "credit_note") return;

    expect(result.ticket).toMatchObject({
      total: -890400,
      timestamp: "2026-11-07T13:54:00.000Z",
      documentNumber: "NE1846",
      referencedDocument: "FVA38573",
      sellerId: "66760465",
      sellerName: "FERNANDEZ ROJAS MARIA CLAUDIA",
    });
    // Conserva la Ñ y deja el precio positivo: lo negativo es la cantidad y el importe.
    expect(result.ticket.items).toEqual([
      { description: "SUPERTIENDAS CAÑAVERAL 5 LITROS", quantity: -40, unitPrice: 3380, subtotal: -135200 },
      { description: "SUPERTIENDAS CAÑAVERAL 1 LITRO", quantity: -200, unitPrice: 767, subtotal: -153400 },
      { description: "SUPERTIENDAS CAÑAVERAL 600 ML", quantity: -600, unitPrice: 1003, subtotal: -601800 },
    ]);
    // Sin IVA ni descuentos impresos: no se inventan.
    expect(result.ticket.tax).toBeUndefined();
    expect(result.ticket.discount).toBeUndefined();
  });

  it("el IVA y el descuento global se guardan en negativo cuando cierran", () => {
    const text = fixture("nota-credito-NE1846.txt")
      // bruto 890,400 − descuento global 40,400 + IVA 160,000 = 1,010,000
      .replace("|         890,400.00  |               0.00  |               0.00  |         890,400.00  |               0.00  |           890,400.00    |",
               "|         890,400.00  |               0.00  |          40,400.00  |         850,000.00  |         160,000.00  |         1,010,000.00    |");
    const result = parseCreditNotePdfText(text);
    expect(result.kind).toBe("credit_note");
    if (result.kind === "credit_note") expect(result.ticket).toMatchObject({ total: -1010000, tax: -160000, discount: -40400 });
  });

  it("rechaza una nota cuyo total impreso no cierra, o cuyas líneas no suman el bruto", () => {
    const base = fixture("nota-credito-NE1846.txt");
    expect(parseCreditNotePdfText(base.replace(/890,400\.00\s+\|\s*$/m, "1.00    |"))).toMatchObject({ kind: "invalid" });
    expect(parseCreditNotePdfText(base.replace("601,800.00", "999,999.00"))).toMatchObject({ kind: "invalid", reason: expect.stringMatching(/líneas suman/) });
  });

  it("reporta lo que falta en vez de adivinar", () => {
    const base = fixture("nota-credito-NE1846.txt");
    expect(parseCreditNotePdfText(base.replace("Nt_CRD", "Nro"))).toEqual({ kind: "invalid", reason: "no trae el número de nota crédito" });
    expect(parseCreditNotePdfText(base.replace(/Fecha : 2026-NOV-07 08:54 AM/, "Fecha : sin fecha"))).toEqual({ kind: "invalid", reason: "no trae la fecha de la nota" });
    expect(parseCreditNotePdfText(base.replace("NIT.: 900528724-6", ""))).toEqual({ kind: "invalid", reason: "no trae el NIT del emisor" });
    expect(parseCreditNotePdfText(base.replace("TOTAL_BRUTO", "X"))).toMatchObject({ kind: "invalid" });
    expect(parseCreditNotePdfText("FACTURA ELECTRONICA DE VENTA")).toMatchObject({ kind: "invalid" });
  });

  it("sin vendedor impreso igual lee la nota (el vendedor es opcional aquí)", () => {
    const result = parseCreditNotePdfText(fixture("nota-credito-NE1846.txt").replace(/Vendedor\s*:.*$/m, ""));
    expect(result.kind).toBe("credit_note");
    if (result.kind === "credit_note") expect(result.ticket.sellerId).toBeUndefined();
  });

  it("isCreditNotePdfText distingue la nota de una factura", () => {
    expect(isCreditNotePdfText(fixture("nota-credito-NE1845.txt"))).toBe(true);
    expect(isCreditNotePdfText("|      FACTURA ELECTRONICA DE VENTA      |")).toBe(false);
  });
});
