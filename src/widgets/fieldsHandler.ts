import type { APIGatewayProxyResult, APIGatewayProxyWithCognitoAuthorizerEvent } from "aws-lambda";

import { resolveActiveTenantIdFromEvent } from "../shared/auth.js";
import { jsonResponse } from "../shared/http.js";
import { CATEGORICAL_FIELDS, EVENT_COUNT_FIELD, NUMERIC_FIELDS, WIDGET_AGGREGATIONS } from "./fields.js";

/**
 * Le dice al armador de widgets del frontend qué campos/agregaciones puede
 * ofrecer, para que no tenga la lista blanca hardcodeada por su cuenta (que
 * además tendría que mantenerse a mano en sincro con `fields.ts`).
 */
export async function handler(event: APIGatewayProxyWithCognitoAuthorizerEvent): Promise<APIGatewayProxyResult> {
  const tenantId = await resolveActiveTenantIdFromEvent(event);
  if (!tenantId) {
    return jsonResponse(403, { error: "no autenticado" });
  }

  return jsonResponse(200, {
    numericFields: [...NUMERIC_FIELDS, EVENT_COUNT_FIELD],
    categoricalFields: CATEGORICAL_FIELDS,
    aggregations: WIDGET_AGGREGATIONS,
  });
}
