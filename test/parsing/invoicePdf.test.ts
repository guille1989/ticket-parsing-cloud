import { parseInvoicePdfText } from "../../src/parsing/invoicePdf";

/**
 * Texto con la forma que sube el agente (una línea por renglón impreso). Las
 * líneas salen de facturas reales de Alamo con los clientes cambiados.
 */
function invoiceText(seller: string, overrides: { number?: string; title?: string } = {}): string {
  return [
    "                                                                                               |      FACTURA ELECTRONICA DE VENTA      |",
    "                                                     NIT.: 900528724-6                         +----------------------------------------+",
    `                                                  CRA 36 10 549 BODEGA 5                       | Numero: ${overrides.number ?? "FVA38478"}                       |`,
    "| Cliente : CLIENTE DE PRUEBA SAS                                   | Forma de Pago: CREDITO CREDITO |",
    "| NIT.      :       890323309-6 Codigo: 890323309                   +------------------------------------------+------------------------+",
    `| Direccion : CRA 36 10 107 ZN ARROYOHONDO                          | Vendedor: ${seller} |`,
    "|Reg I t e m             D e s c r i p c i o n                    Mo     Cantidad  U.M Precio_Unit.     Descuento    Valor_Total  Impto |",
  ]
    .join("\n")
    .replace("FACTURA ELECTRONICA DE VENTA", overrides.title ?? "FACTURA ELECTRONICA DE VENTA");
}

describe("parseInvoicePdfText", () => {
  test("vendedor persona: cédula, nombre (con Ñ), número de factura y NIT del emisor sin dígito de verificación", () => {
    const result = parseInvoicePdfText(invoiceText("1144047585    RIOS NOREÑA DANIELA                       "));
    expect(result).toEqual({
      kind: "invoice",
      documentNumber: "FVA38478",
      issuerId: "900528724",
      sellerId: "1144047585",
      sellerName: "RIOS NOREÑA DANIELA",
    });
  });

  test("vendedor = la propia empresa (venta directa): se lee igual, con su NIT y razón social", () => {
    const result = parseInvoicePdfText(invoiceText("900528724     INDUSTRIA ALIMENTICIA ALAMO SAS           ", { number: "FVA38765" }));
    expect(result).toMatchObject({
      kind: "invoice",
      documentNumber: "FVA38765",
      issuerId: "900528724",
      sellerId: "900528724",
      sellerName: "INDUSTRIA ALIMENTICIA ALAMO SAS",
    });
  });

  test("el NIT del emisor es el del encabezado, no el del cliente que aparece después", () => {
    const result = parseInvoicePdfText(invoiceText("66760465      FERNANDEZ ROJAS MARIA CLAUDIA             "));
    expect(result).toMatchObject({ kind: "invoice", issuerId: "900528724" });
  });

  test("el nombre se corta antes del borde de la tabla y sin espacios de más", () => {
    const result = parseInvoicePdfText(invoiceText("1130683823    PELAEZ   OTERO   NATHALIA"));
    expect(result).toMatchObject({ kind: "invoice", sellerName: "PELAEZ OTERO NATHALIA" });
  });

  // Forma real de una nota crédito de Alamo (NE1845/NE1846 de nov-2026), con el cliente cambiado.
  const creditNoteText = (seller: string, number = "NE1846") =>
    [
      "                                             INDUSTRIA ALIMENTICIA ALAMO S.A.S                 +----------------------------------------+",
      "                                                                                               | Nota Credito de la Factura Electronica |",
      "                                                     NIT.: 900528724-6                         |                 de Venta               |",
      `                                                           YUMBO                               | Nt_CRD: ${number}                         |`,
      "| Cliente   : CLIENTE DE PRUEBA SAS                                   Factura   : FVA38573                                              |",
      `| Direccion : CR 80 13 A 261 OF 110 CC AQUARELA                       Vendedor  : ${seller} |`,
      "| Motivo Devol : 45 DEVOLUCION                                                                                                          |",
    ].join("\n");

  test("una nota crédito se lee igual: su número (Nt_CRD) y su propio vendedor", () => {
    expect(parseInvoicePdfText(creditNoteText("66760465      FERNANDEZ ROJAS MARIA CLAUDIA     "))).toEqual({
      kind: "invoice",
      documentNumber: "NE1846",
      issuerId: "900528724",
      sellerId: "66760465",
      sellerName: "FERNANDEZ ROJAS MARIA CLAUDIA",
    });
    expect(parseInvoicePdfText(creditNoteText("900528724     INDUSTRIA ALIMENTICIA ALAMO SAS     ", "NE1845"))).toMatchObject({
      documentNumber: "NE1845",
      sellerName: "INDUSTRIA ALIMENTICIA ALAMO SAS",
    });
  });

  test("una nota crédito sin su número es inválida; una nota débito sigue ignorada", () => {
    expect(parseInvoicePdfText(creditNoteText("1 PEPE").replace("Nt_CRD", "Nro"))).toEqual({ kind: "invalid", reason: "no trae el número de nota crédito" });
    expect(parseInvoicePdfText(invoiceText("1 PEPE", { title: "Nota Debito de la Factura Electronica" })).kind).toBe("ignored");
  });

  test("sin vendedor, sin número o sin NIT del emisor es inválido, con el motivo a la vista", () => {
    expect(parseInvoicePdfText(invoiceText("").replace("Vendedor:  |", "Vendedor:|"))).toEqual({ kind: "invalid", reason: "no trae el vendedor" });
    expect(parseInvoicePdfText(invoiceText("1 PEPE").replace("Numero:", "Nro:"))).toEqual({ kind: "invalid", reason: "no trae el número de factura" });
    expect(parseInvoicePdfText(invoiceText("1 PEPE").replace("NIT.: 900528724-6", ""))).toMatchObject({ kind: "invalid" });
  });

  test("texto cualquiera que no es una factura se ignora", () => {
    expect(parseInvoicePdfText("hola mundo").kind).toBe("ignored");
    expect(parseInvoicePdfText("").kind).toBe("ignored");
  });
});
