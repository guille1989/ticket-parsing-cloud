import { BedrockRuntimeClient, ConverseCommand, type ContentBlock } from "@aws-sdk/client-bedrock-runtime";

import {
  isNotASale,
  normalizePaymentMethod,
  type NotASale,
  parseTicketJson,
  sendWithThrottleRetry,
  sleep,
  TICKET_JSON_SHAPE,
} from "./bedrockShared.js";
import { reconcileLineDiscount, reconcileWithTaxSection } from "./taxSection.js";
import type { ParsedTicket } from "./types.js";

const bedrock = new BedrockRuntimeClient({});

/** Un ticket que ni Bedrock puede leer no debería costar más de esto en imágenes. */
const MAX_TILES = 12;

const SYSTEM_PROMPT = `Sos un extractor de datos de tickets y facturas de venta. Se te dan una o más imágenes que juntas forman UN ticket impreso, en franjas verticales de arriba hacia abajo (suele ser una factura electrónica colombiana de un POS como Loggro). Devolvé SOLO JSON, sin markdown ni texto extra, con esta forma exacta:

${TICKET_JSON_SHAPE}

Reglas estrictas:
- Números colombianos: el punto es separador de miles y la coma es decimal ("$ 6.100" = 6100). Todos los montos van como número entero sin símbolo ni separadores (6100, no "6.100" ni "$6.100").
- "items": una entrada por cada línea de PRODUCTO de la factura (no de la sección de impuestos). Tomá "quantity" de la columna Cantidad y "unitPrice" de la columna Precio de esa fila. "subtotal" = el valor de la columna Total/Importe de ESA MISMA fila; si esa columna no está o no se lee, usá quantity × unitPrice. Siempre tiene que cumplirse subtotal = quantity × unitPrice para cada ítem — si no da exacto, algo se leyó mal, revisá los tres valores de esa fila. "voided" true solo si la línea figura anulada.
- Primero fijate QUÉ documento es. Si NO es una factura de venta sino un reporte de caja — "Comprobante Informe Diario", "Informe Diario", "Cierre de caja", "Cuadre de caja", "Arqueo", "Informe Z" — respondé exactamente {"notASale":true}. Se reconoce porque en vez de productos con cantidad y precio lista medios de pago (Datafono, Efectivo, QR, Rappi) con "No. Trans." y el total vendido en el día. NUNCA conviertas esas filas en ítems: sumarían como venta el día entero otra vez.
- NUNCA metas como ítem un medio de pago ni las líneas que vienen DESPUÉS de "VALOR A PAGAR": "Efectivo" (el monto que pagó el cliente), "QR", "Datafono", "Tarjeta", "Nequi", "Daviplata", "Transferencia", "Cambio" (el vuelto), "Medio de pago", "Forma de pago", "Observaciones", "Atendido Por", "Mesa", el código QR o el CUFE. Esas no son productos — no tienen cantidad ni precio unitario real, y metidas como ítem rompen la cuenta. Ignoralas como ítems. Lo único que sí se rescata de ahí es el medio de pago (regla siguiente).
- "paymentMethod": con qué pagó el cliente, copiado del valor de la línea "Medio de pago" del encabezado (ej. "QR", "Efectivo", "Datafono", "Nequi"); NO de "Forma de pago" (que dice Contado/Crédito) ni de la línea "Efectivo" que muestra el monto recibido. Si el ticket no tiene "Medio de pago" o no se lee, null. No lo deduzcas de otros datos.
- Sección de impuestos ("Impuestos", "IVA") con columnas Base e Impuesto: poné en "tax" el total de la columna Impuesto y en "taxBase" el total de la columna Base (los dos null si no hay esa sección). Son totales de TODA la factura: NUNCA los uses como "subtotal" ni "unitPrice" de un ítem, aunque coincidan con uno.
- En estas facturas el Precio y el Total de cada línea YA incluyen el IVA: la suma de los "subtotal" de los ítems es el VALOR A PAGAR. Base + Impuesto es solo la parte con IVA: da el VALOR A PAGAR, o menos si hay productos exentos. Nunca le sumes el IVA a un precio ni al total.
- A veces un código de producto largo empuja las columnas Precio/Total fuera del papel y no se ven. Si pasa: con UNA sola línea de producto, su "subtotal" es el VALOR A PAGAR y "unitPrice" = VALOR A PAGAR / cantidad. Con VARIAS líneas, poné 0 en "unitPrice" y "subtotal" de las que no tengan precio visible — no repartas el total ni la Base entre ellas ni inventes precios.
- "total": copiá el valor final impreso ("VALOR A PAGAR", "TOTAL"), no lo calcules. El efectivo recibido y el cambio NUNCA forman parte de esta cuenta.
- DESCUENTOS POR LÍNEA: a veces debajo de un producto aparece una línea con monto NEGATIVO ("-$ 8.000", "-$ 5.400") sin código ni cantidad: es una promoción aplicada a ese producto. NUNCA la conviertas en ítem (ni normal ni "voided"): el ítem conserva su cantidad, precio y subtotal completos, y el monto va SUMADO (en positivo) en "discount". Con varias líneas negativas, "discount" es la suma de todas. Así cuadra: suma de subtotales − discount = VALOR A PAGAR. Ejemplo: "4 Und. $ 4.000 $ 16.000" seguido de "-$ 8.000" y VALOR A PAGAR $ 8.000 → un ítem con subtotal 16000 y "discount":8000. Una línea de producto que dice anulado sí es "voided", pero eso no es lo mismo que una línea negativa.
- "tax" / "discount" / "tip": número si aparecen explícitos, si no null.
- "timestamp": fecha y hora del ticket en ISO 8601, o null si no hay.
- Si las imágenes no son un ticket de venta legible, respondé exactamente {"unparseable":true}. No inventes valores que no estén en la imagen.
- Respondé SOLO el JSON.`;

const PAYMENT_METHOD_PROMPT = `Se te dan una o más imágenes que juntas forman UN ticket impreso (factura electrónica colombiana de un POS como Loggro), en franjas verticales de arriba hacia abajo. Tu única tarea es leer con qué pagó el cliente. Devolvé SOLO JSON, sin markdown ni texto extra: {"paymentMethod":string|null}

Reglas estrictas:
- Copiá el valor de la línea "Medio de pago" del encabezado (ej. "QR", "Efectivo", "Datafono", "Nequi"), tal como está impreso.
- NO uses "Forma de pago" (dice Contado/Crédito), ni la línea "Efectivo: $ ..." que muestra el monto recibido después del total, ni "Cambio".
- Si el ticket no tiene la línea "Medio de pago", si no se lee, o si el documento no es una factura de venta (por ejemplo un informe de caja), respondé {"paymentMethod":null}. No lo deduzcas de ningún otro dato.`;

/**
 * Lee SOLO el medio de pago de un ticket-imagen — para completar tickets ya
 * guardados sin volver a extraer (y arriesgar cambiar) ítems ni totales.
 * `raw` es el texto que leyó el modelo (para auditar); `paymentMethod` ya viene
 * normalizado (ver `normalizePaymentMethod`). Ambos `null`/`undefined` si no
 * hay medio de pago o no se pudo leer — nunca lanza por una imagen ilegible.
 */
export async function tryBedrockPaymentMethod(
  pngTiles: Buffer[],
  modelId: string,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<{ raw: string | null; paymentMethod?: string }> {
  if (pngTiles.length === 0) return { raw: null };

  const content: ContentBlock[] = [
    { text: "Leé el medio de pago de este ticket. Las imágenes son franjas verticales del mismo ticket, en orden de arriba hacia abajo." },
    ...pngTiles.slice(0, MAX_TILES).map<ContentBlock>((bytes) => ({
      image: { format: "png", source: { bytes } },
    })),
  ];

  const response = await sendWithThrottleRetry(
    () =>
      bedrock.send(
        new ConverseCommand({
          modelId,
          system: [{ text: PAYMENT_METHOD_PROMPT }],
          messages: [{ role: "user", content }],
          inferenceConfig: { maxTokens: 100, temperature: 0 },
        }),
      ),
    wait,
  );

  const text = response.output?.message?.content?.find((block) => typeof block.text === "string")?.text;
  const match = text?.match(/\{[\s\S]*\}/);
  if (!match) return { raw: null };
  try {
    const raw: unknown = JSON.parse(match[0])?.paymentMethod;
    if (typeof raw !== "string" || !raw.trim()) return { raw: null };
    return { raw: raw.trim(), paymentMethod: normalizePaymentMethod(raw) };
  } catch {
    return { raw: null };
  }
}

/**
 * OCR + extracción de un ticket que el POS imprimió como imagen. Recibe las
 * franjas PNG ya reconstruidas (`escpos.extractRasterTiles`). Devuelve
 * `null` (nunca lanza por una imagen que no pudo leer) para que el llamador
 * lo trate igual que cualquier otro parseo que no matcheó, o `NotASale` si
 * la imagen es un reporte de caja y no una venta. Lo que devuelve el modelo
 * pasa por `reconcileWithTaxSection` antes de salir. El throttling se
 * reintenta acá mismo (ver `bedrockShared.ts`).
 */
export async function tryBedrockVision(
  pngTiles: Buffer[],
  modelId: string,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<ParsedTicket | NotASale | null> {
  if (pngTiles.length === 0) return null;

  const content: ContentBlock[] = [
    { text: "Extraé los datos de este ticket. Las imágenes son franjas verticales del mismo ticket, en orden de arriba hacia abajo." },
    ...pngTiles.slice(0, MAX_TILES).map<ContentBlock>((bytes) => ({
      image: { format: "png", source: { bytes } },
    })),
  ];

  const response = await sendWithThrottleRetry(
    () =>
      bedrock.send(
        new ConverseCommand({
          modelId,
          system: [{ text: SYSTEM_PROMPT }],
          messages: [{ role: "user", content }],
          inferenceConfig: { maxTokens: 2048, temperature: 0 },
        }),
      ),
    wait,
  );

  const text = response.output?.message?.content?.find((block) => typeof block.text === "string")?.text;
  const result = text ? parseTicketJson(text) : null;
  return result === null || isNotASale(result) ? result : reconcileWithTaxSection(reconcileLineDiscount(result));
}
