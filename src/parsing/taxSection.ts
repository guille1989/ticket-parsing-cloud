import type { ParsedItem, ParsedTicket } from "./types.js";

/**
 * Descripción de la única línea que queda cuando los precios por producto
 * no se pueden leer. Fija a propósito (no "2× ALMO., 2× CAFE LECHE") para
 * que en ventas por producto todo lo no atribuible sume en UN renglón
 * visible, en vez de repartirse en productos con montos inventados.
 */
export const UNATTRIBUTED_DESCRIPTION = "Sin desglose (precios no legibles)";

const TOLERANCE_ABS = 1;

function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= TOLERANCE_ABS;
}

/**
 * Corrige lo que el OCR de una factura colombiana impresa como imagen
 * (Loggro) arma mal con la sección de impuestos. En esas facturas el
 * Precio/Total de cada línea YA incluye el IVA, la suma de líneas es el
 * VALOR A PAGAR y Base + Impuesto es la parte gravada (todo el VALOR A
 * PAGAR, salvo productos exentos). Cuando un código de producto largo empuja las
 * columnas Precio/Total fuera del papel, los precios por línea no están en
 * la imagen y el modelo los inventaba con Base e Impuesto:
 *
 * - 1 ítem con el total inflado: total = precio + IVA otra vez (6262 en una
 *   venta de 5400). Se corrige con Base + Impuesto impresos.
 * - 1 ítem a precio base (4454 en vez de 5300). Con una sola línea de
 *   producto, su total ES el VALOR A PAGAR.
 * - Varios ítems con la Base o el Impuesto como precio de un producto, la
 *   Base repartida entre productos, o precios en 0: el reparto no se puede
 *   saber, así que se guarda el total en una sola línea
 *   `UNATTRIBUTED_DESCRIPTION` — el total sigue sumando bien en ventas, sin
 *   inventarle montos a ningún producto.
 *
 * Solo corrige lo que se puede saber con exactitud cruzando números
 * impresos; lo demás lo sigue decidiendo `checkEconomicCoherence`. Las
 * correcciones de 1 ítem exigen `taxBase` (sin él, "precio a base" y "total
 * inflado" dan la misma cuenta y no se distinguen). Con descuento o propina
 * no toca nada: no sabemos cómo los compone el POS con la Base.
 *
 * Es solo para el camino de imagen: un POS de texto puede imprimir líneas
 * sin IVA, y ahí "ítems = Base" es correcto.
 */
export function reconcileWithTaxSection(ticket: ParsedTicket): ParsedTicket {
  const { tax, taxBase } = ticket;
  // Con un impuesto dentro de la tolerancia, "suma = Base" y "suma = total"
  // serían indistinguibles.
  if (tax === undefined || tax <= TOLERANCE_ABS || ticket.discount !== undefined || ticket.tip !== undefined) {
    return ticket;
  }

  const products = ticket.items.filter((item) => !item.voided);
  const productsSum = products.reduce((sum, item) => sum + item.subtotal, 0);
  let total = ticket.total;

  // El modelo le volvió a sumar el IVA al total: los ítems ya dan Base +
  // Impuesto (lo impreso) y el total es eso más el impuesto otra vez. Se
  // exigen las dos igualdades, no solo "total ≠ Base + Impuesto": con
  // productos exentos el total es legítimamente mayor (ver
  // `checkEconomicCoherence`), y si el modelo se saltó la línea exenta no hay
  // que bajarle el total a la parte gravada.
  if (taxBase !== undefined && near(productsSum, taxBase + tax) && near(total, productsSum + tax)) {
    total = taxBase + tax;
  }

  if (products.length === 1) {
    const [item] = products;
    const totalConfirmed = taxBase !== undefined && near(total, taxBase + tax);
    if (totalConfirmed && !near(item.subtotal, total) && (near(item.subtotal, taxBase) || item.subtotal === 0)) {
      return { ...ticket, total, items: [{ ...item, subtotal: total, unitPrice: total / item.quantity }] };
    }
    return { ...ticket, total };
  }

  if (products.length >= 2) {
    // La Base impresa, y la que se deduce del total: con productos exentos
    // no coinciden, y el modelo usaba cualquiera de las dos como precio.
    const bases = taxBase !== undefined ? [taxBase, total - tax] : [total - tax];
    const isBase = (amount: number) => bases.some((base) => near(amount, base));
    const taxSectionLeaked = products.some((item) => Math.round(item.subtotal) === Math.round(tax) || isBase(item.subtotal));
    const sumsToBase = isBase(productsSum);
    const unreadablePrices = products.some((item) => item.subtotal === 0) && !near(productsSum, total);
    if (taxSectionLeaked || sumsToBase || unreadablePrices) {
      const unattributed: ParsedItem = {
        description: UNATTRIBUTED_DESCRIPTION,
        quantity: 1,
        unitPrice: total,
        subtotal: total,
        voided: false,
      };
      return { ...ticket, total, items: [unattributed] };
    }
  }

  return { ...ticket, total };
}

/**
 * Máxima diferencia relativa entre el descuento que leyó el modelo y el que
 * implican los números impresos para considerarlo una mala lectura de dígitos
 * (y no un ticket que realmente no cierra).
 */
const LINE_DISCOUNT_MISREAD_TOLERANCE = 0.15;

/**
 * Loggro imprime las promociones como una línea negativa debajo del producto
 * ("-$ 8.000"). Esa columna Total suele salirse del papel y el monto llega
 * cortado ("-$ 5."), así que el modelo lo adivina (5000 en vez de 5400, 10400
 * en vez de 10800) y `checkEconomicCoherence` rechaza una venta real.
 *
 * Si el modelo vio un descuento (`discount > 0`) pero los ítems − descuento no
 * dan el VALOR A PAGAR, el descuento implícito es ítems − total. Solo se acepta
 * cuando está a ≤ 15 % del leído: eso es una mala lectura de dígitos; una
 * diferencia mayor es un ítem mal leído y debe seguir fallando. Sin descuento
 * leído, con propina o con el IVA sumado al total no toca nada.
 */
export function reconcileLineDiscount(ticket: ParsedTicket): ParsedTicket {
  const { discount } = ticket;
  if (discount === undefined || !(discount > 0) || ticket.tip !== undefined) return ticket;

  const productsSum = ticket.items.filter((item) => !item.voided).reduce((sum, item) => sum + item.subtotal, 0);
  if (near(productsSum - discount, ticket.total)) return ticket;

  const implied = productsSum - ticket.total;
  if (implied <= 0 || Math.abs(implied - discount) > implied * LINE_DISCOUNT_MISREAD_TOLERANCE) return ticket;
  return { ...ticket, discount: implied };
}
