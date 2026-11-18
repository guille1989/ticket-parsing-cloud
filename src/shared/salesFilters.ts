/**
 * Qué documentos entran en las cifras de venta (columna `doctype` de Athena).
 *
 * Las filas anteriores al campo no lo traen (NULL), y todo ticket de impresora
 * es una venta: de ahí el COALESCE.
 *
 * Una nota crédito se guarda con total, importes y cantidades en NEGATIVO (ver
 * `parsing/ubl.ts`), así que sumarla junto a las ventas deja el valor neto. Lo
 * que NO debe hacer es contarse como una venta más: un "número de ventas", un
 * ticket promedio o un máximo se calculan sobre `SALES_ONLY_FILTER`.
 */
export const SALES_ONLY_FILTER = "COALESCE(doctype, 'sale') = 'sale'";

/** Ventas y notas crédito: para SUMAS que deben quedar netas de devoluciones. */
export const SALES_AND_CREDIT_NOTES_FILTER = "COALESCE(doctype, 'sale') IN ('sale', 'credit_note')";

/** 1 por cada ticket que es una venta y 0 por cada nota crédito; se suma para contar solo ventas. */
export const IS_SALE_FLAG = "MAX(CASE WHEN COALESCE(doctype, 'sale') = 'sale' THEN 1 ELSE 0 END)";
