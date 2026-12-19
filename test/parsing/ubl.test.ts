import { readFileSync } from "node:fs";
import { join } from "node:path";

import { decodeXmlBytes, isSaleDocument, parseUblInvoice, readUblIdentity, type UblIdentity } from "../../src/parsing/ubl";

function fixture(name: string): string {
  return decodeXmlBytes(readFileSync(join(process.cwd(), "fixtures", "ubl", name)));
}

describe("parseUblInvoice", () => {
  it("lee una factura de venta exportada por el ERP (sin firma)", () => {
    const result = parseUblInvoice(fixture("fe-erp-38267.xml"));
    expect(result.kind).toBe("sale");
    if (result.kind !== "sale") return;

    expect(result.ticket.documentNumber).toBe("FVA38267");
    expect(result.ticket.total).toBe(530000);
    // 12:07 en UTC-5 son las 17:07 UTC.
    expect(result.ticket.timestamp).toBe("2026-10-22T17:07:00.000Z");
    expect(result.ticket.items).toEqual([
      { description: "AGUA TRATADA 600 ML BALA SIN GAS", quantity: 10, unitPrice: 35000, subtotal: 350000 },
      { description: "AGUA TRATADA 600 ML BALA CON GAS", quantity: 5, unitPrice: 36000, subtotal: 180000 },
    ]);
    // Facturas de agua tratada: sin IVA ni descuento, no se inventan.
    expect(result.ticket.tax).toBeUndefined();
    expect(result.ticket.discount).toBeUndefined();
  });

  it("lee la copia firmada aunque tenga caracteres de reemplazo y una sola línea", () => {
    const result = parseUblInvoice(fixture("fe-firmada-38266.xml"));
    expect(result.kind).toBe("sale");
    if (result.kind !== "sale") return;

    expect(result.ticket.documentNumber).toBe("FVA38266");
    expect(result.ticket.total).toBe(364000);
    expect(result.ticket.timestamp).toBe("2026-10-22T17:00:00.000Z");
    expect(result.ticket.items.map((i) => [i.quantity, i.unitPrice, i.subtotal])).toEqual([
      [6, 36000, 216000],
      [4, 37000, 148000],
    ]);
  });

  it("la copia firmada y la del ERP de la misma factura dan la misma venta", () => {
    const erp = parseUblInvoice(fixture("fe-erp-38267.xml"));
    const signed = parseUblInvoice(fixture("fe-firmada-38267.xml"));
    expect(signed).toEqual(erp);
  });

  it("no cuenta un documento soporte (una compra) como venta", () => {
    const result = parseUblInvoice(fixture("documento-soporte-DECS1.xml"));
    expect(result.kind).toBe("not-sale");
    if (result.kind === "not-sale") expect(result.reason).toMatch(/documento soporte/);
  });

  it("no cuenta como nota crédito de venta el ajuste a un documento soporte (DC, tipo 95)", () => {
    const xml = fixture("nota-ajuste-documento-soporte-DC88.xml");
    const result = parseUblInvoice(xml);
    expect(result.kind).toBe("not-sale");
    if (result.kind === "not-sale") expect(result.reason).toMatch(/documento soporte/);
    const identity = readUblIdentity(xml);
    expect(identity).toMatchObject({ documentNumber: "DC88", kind: "credit_note", typeCode: "95" });
    expect(isSaleDocument(identity as UblIdentity)).toBe(false);
  });

  describe("notas crédito", () => {
    // Estructura DIAN UBL 2.1 de una nota crédito, reducida a lo que se lee.
    function creditNote(overrides: { reference?: string; payable?: string; tax?: string } = {}): string {
      const reference =
        overrides.reference ??
        "<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>FVA38091</cbc:ID><cbc:UUID>abc</cbc:UUID></cac:InvoiceDocumentReference></cac:BillingReference>";
      return `<?xml version="1.0"?>
<CreditNote xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
<cbc:ID>NE18430</cbc:ID><cbc:IssueDate>2026-10-16</cbc:IssueDate><cbc:IssueTime>09:30:00-05:00</cbc:IssueTime>
${reference}
<cac:AccountingSupplierParty><cac:Party><cac:PartyTaxScheme><cbc:RegistrationName>ALAMO</cbc:RegistrationName><cbc:CompanyID>900528724</cbc:CompanyID></cac:PartyTaxScheme></cac:Party></cac:AccountingSupplierParty>
<cac:AccountingCustomerParty><cac:Party><cac:PartyTaxScheme><cbc:RegistrationName>CLIENTE DE PRUEBA DOS SAS</cbc:RegistrationName><cbc:CompanyID>900000002</cbc:CompanyID></cac:PartyTaxScheme></cac:Party></cac:AccountingCustomerParty>
${overrides.tax ? `<cac:TaxTotal><cbc:TaxAmount currencyID="COP">${overrides.tax}</cbc:TaxAmount></cac:TaxTotal>` : ""}
<cac:LegalMonetaryTotal><cbc:LineExtensionAmount currencyID="COP">180000.00</cbc:LineExtensionAmount><cbc:PayableAmount currencyID="COP">${overrides.payable ?? "180000.00"}</cbc:PayableAmount></cac:LegalMonetaryTotal>
<cac:CreditNoteLine><cbc:ID>1</cbc:ID><cbc:CreditedQuantity unitCode="NIU">5.000</cbc:CreditedQuantity><cbc:LineExtensionAmount currencyID="COP">180000.00</cbc:LineExtensionAmount>
<cac:Item><cbc:Description>AGUA TRATADA 600 ML BALA CON GAS</cbc:Description></cac:Item><cac:Price><cbc:PriceAmount currencyID="COP">36000.00</cbc:PriceAmount></cac:Price></cac:CreditNoteLine>
</CreditNote>`;
    }

    it("la lee como un ticket en negativo ligado a la factura que corrige", () => {
      const result = parseUblInvoice(creditNote());
      expect(result.kind).toBe("sale");
      if (result.kind !== "sale") return;
      expect(result.ticket).toMatchObject({
        docType: "credit_note",
        documentNumber: "NE18430",
        referencedDocument: "FVA38091",
        total: -180000,
        customerName: "CLIENTE DE PRUEBA DOS SAS",
        timestamp: "2026-10-16T14:30:00.000Z",
      });
      // El precio unitario queda positivo; lo negativo es la cantidad y el importe.
      expect(result.ticket.items).toEqual([
        { description: "AGUA TRATADA 600 ML BALA CON GAS", quantity: -5, unitPrice: 36000, subtotal: -180000 },
      ]);
    });

    it("el impuesto también queda en negativo", () => {
      const result = parseUblInvoice(creditNote({ tax: "34200.00", payable: "214200.00" }));
      expect(result.kind).toBe("sale");
      if (result.kind === "sale") expect(result.ticket).toMatchObject({ tax: -34200, total: -214200 });
    });

    it("sin referencia a factura no inventa una", () => {
      const result = parseUblInvoice(creditNote({ reference: "" }));
      expect(result.kind).toBe("sale");
      if (result.kind === "sale") expect(result.ticket.referencedDocument).toBeUndefined();
    });

    it("rechaza una nota cuyo total no cierra", () => {
      expect(parseUblInvoice(creditNote({ payable: "1.00" }))).toMatchObject({ kind: "invalid" });
    });

    it("readUblIdentity la distingue de una factura y devuelve la referencia", () => {
      expect(readUblIdentity(creditNote())).toMatchObject({
        kind: "credit_note",
        documentNumber: "NE18430",
        issuerId: "900528724",
        referencedDocument: "FVA38091",
      });
      expect(readUblIdentity(fixture("fe-erp-38267.xml"))).toMatchObject({ kind: "invoice", typeCode: "01" });
    });
  });

  it("no cuenta una nota débito como venta", () => {
    expect(parseUblInvoice('<DebitNote xmlns="urn:x"><ID>ND1</ID></DebitNote>')).toMatchObject({ kind: "not-sale" });
  });

  it("rechaza una factura cuyas líneas no suman lo que declara", () => {
    const xml = fixture("fe-erp-38267.xml").replace(
      /(<cbc:LineExtensionAmount currencyID="COP">)530000\.00/,
      "$1999999.00",
    );
    const result = parseUblInvoice(xml);
    expect(result.kind).toBe("invalid");
    if (result.kind === "invalid") expect(result.reason).toMatch(/líneas suman/);
  });

  it("rechaza una factura cuyo total a pagar no cierra", () => {
    const xml = fixture("fe-erp-38267.xml").replace(
      /(<cbc:PayableAmount currencyID="COP">)530000\.00/,
      "$1123.00",
    );
    const result = parseUblInvoice(xml);
    expect(result.kind).toBe("invalid");
    if (result.kind === "invalid") expect(result.reason).toMatch(/no cierra/);
  });

  it("suma el IVA del documento una sola vez y lo reporta aparte", () => {
    const xml = fixture("fe-erp-38267.xml").replace(
      "<cac:LegalMonetaryTotal>",
      '<cac:TaxTotal><cbc:TaxAmount currencyID="COP">100700.00</cbc:TaxAmount></cac:TaxTotal><cac:LegalMonetaryTotal>',
    ).replace(
      /(<cbc:PayableAmount currencyID="COP">)530000\.00/,
      "$1630700.00",
    );
    const result = parseUblInvoice(xml);
    expect(result.kind).toBe("sale");
    if (result.kind !== "sale") return;
    expect(result.ticket.tax).toBe(100700);
    expect(result.ticket.total).toBe(630700);
  });

  it("deriva el precio unitario del importe cuando el precio declarado no lo reproduce", () => {
    const xml = fixture("fe-erp-38267.xml")
      .replace(/<cbc:PriceAmount currencyID="COP">35000\.00/, '<cbc:PriceAmount currencyID="COP">7.00');
    const result = parseUblInvoice(xml);
    expect(result.kind).toBe("sale");
    if (result.kind === "sale") expect(result.ticket.items[0].unitPrice).toBe(35000);
  });

  it("reporta XML mal formado como inválido, sin lanzar", () => {
    expect(parseUblInvoice("<Invoice><ID>")).toMatchObject({ kind: "invalid" });
  });

  describe("datos extra de la venta", () => {
    it("lee el cliente, el tipo de documento y el vencimiento del pago; no copia la dirección", () => {
      const result = parseUblInvoice(fixture("fe-erp-38267.xml"));
      expect(result.kind).toBe("sale");
      if (result.kind !== "sale") return;

      expect(result.ticket).toMatchObject({
        docType: "sale",
        customerName: "CLIENTE DE PRUEBA DOS SAS",
        customerId: "900000002",
        paymentDueDate: "2026-10-22",
      });
      expect(JSON.stringify(result.ticket)).not.toMatch(/CALI/);
      // El fixture no cita una orden de compra: no se inventa.
      expect(result.ticket.purchaseOrder).toBeUndefined();
    });

    it("lee la orden de compra del cliente cuando la factura la cita", () => {
      const xml = fixture("fe-erp-38267.xml").replace(
        "<cbc:DueDate>",
        "<cac:OrderReference><cbc:ID> 4503803859 </cbc:ID></cac:OrderReference><cbc:DueDate>",
      );
      const result = parseUblInvoice(xml);
      if (result.kind !== "sale") throw new Error("se esperaba una venta");
      expect(result.ticket.purchaseOrder).toBe("4503803859");
    });

    it("prefiere el vencimiento de PaymentMeans y cae a cbc:DueDate", () => {
      const withoutMeans = fixture("fe-erp-38267.xml").replace(/<cbc:PaymentDueDate>[^<]*<\/cbc:PaymentDueDate>/, "").replace(
        "<cbc:DueDate>2026-10-22</cbc:DueDate>",
        "<cbc:DueDate>2026-12-10</cbc:DueDate>",
      );
      const fallback = parseUblInvoice(withoutMeans);
      if (fallback.kind !== "sale") throw new Error("se esperaba una venta");
      expect(fallback.ticket.paymentDueDate).toBe("2026-12-10");

      const withMeans = fixture("fe-erp-38267.xml").replace("<cbc:PaymentDueDate>2026-10-22<", "<cbc:PaymentDueDate>2026-11-24<");
      const preferred = parseUblInvoice(withMeans);
      if (preferred.kind !== "sale") throw new Error("se esperaba una venta");
      expect(preferred.ticket.paymentDueDate).toBe("2026-11-24");
    });

    it("ignora un vencimiento que no es una fecha y no lee la fecha de entrega", () => {
      const xml = fixture("fe-erp-38267.xml")
        .replace("<cbc:PaymentDueDate>2026-10-22<", "<cbc:PaymentDueDate>mañana<")
        .replace("<cbc:DueDate>2026-10-22</cbc:DueDate>", "");
      const result = parseUblInvoice(xml);
      if (result.kind !== "sale") throw new Error("se esperaba una venta");
      expect(result.ticket.paymentDueDate).toBeUndefined();
      expect(JSON.stringify(result.ticket)).not.toMatch(/ActualDelivery/i);
    });
  });
});

describe("readUblIdentity", () => {
  it("devuelve número y emisor, iguales en la copia del ERP y en la firmada", () => {
    const erp = readUblIdentity(fixture("fe-erp-38267.xml"));
    const signed = readUblIdentity(fixture("fe-firmada-38267.xml"));
    expect(erp).toEqual({ documentNumber: "FVA38267", issuerId: "900528724", typeCode: "01", kind: "invoice" });
    expect(signed).toEqual(erp);
  });

  it("en un documento soporte el emisor es el proveedor, no el negocio", () => {
    expect(readUblIdentity(fixture("documento-soporte-DECS1.xml"))).toEqual({
      documentNumber: "DECS1",
      issuerId: "10000001",
      typeCode: "05",
      kind: "invoice",
    });
  });

  it("informa un error si faltan datos", () => {
    expect(readUblIdentity("<Invoice/>")).toHaveProperty("error");
  });
});

describe("decodeXmlBytes", () => {
  it("decodifica UTF-8 válido", () => {
    expect(decodeXmlBytes(Buffer.from("<a>Dirección</a>", "utf-8"))).toBe("<a>Dirección</a>");
  });

  it("cae a Windows-1252 si los bytes no son UTF-8 válido", () => {
    expect(decodeXmlBytes(Buffer.from([0x3c, 0x61, 0x3e, 0xf3, 0x3c, 0x2f, 0x61, 0x3e]))).toBe("<a>ó</a>");
  });
});
