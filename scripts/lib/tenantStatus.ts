// Lógica de `scripts/set-tenant-status.ts`: bloquear o desbloquear un negocio.
// Bloqueado corta el acceso en los dos lugares que importan (ver
// TenantRecord.status en shared/types.ts): el login del dashboard (Cognito
// Pre-Authentication trigger, tenants/preAuthHandler.ts) y la subida de tickets
// del agente (ingest/handler.ts).
//
// Al bloquear, además se cierra cualquier sesión ya abierta con
// AdminUserGlobalSignOut — el trigger de Cognito no corre en
// REFRESH_TOKEN_AUTH, así que alguien ya logueado seguiría refrescando su
// sesión sola hasta que expire el refresh token (30 días por default) si no se
// hace esto.
//
// Se separa del script para que lo reutilice la consola de operador y para
// probarla con clientes falsos.
import { AdminUserGlobalSignOutCommand, type CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

import { findTenantUsers } from "./findTenantUsers.js";

export type TenantStatus = "active" | "blocked";

export interface TenantStatusDeps {
  ddb: DynamoDBDocumentClient;
  cognito: CognitoIdentityProviderClient;
  tenantsTable: string;
  userPoolId: string;
  /** Se llama por cada sesión cerrada, en orden (el script lo imprime). */
  onSignedOut?: (username: string) => void;
}

export class TenantNotFoundError extends Error {
  constructor(readonly tenantId: string) {
    super(`no existe ningún tenant con id ${tenantId}`);
  }
}

export function isTenantStatus(value: unknown): value is TenantStatus {
  return value === "active" || value === "blocked";
}

/**
 * Cambia `status` del negocio (condicional: falla con `TenantNotFoundError` si
 * no existe) y, al bloquear, cierra las sesiones de todos sus usuarios.
 * Devuelve los usuarios a los que se les cerró la sesión.
 */
export async function setTenantStatus(
  deps: TenantStatusDeps,
  tenantId: string,
  status: TenantStatus,
): Promise<{ status: TenantStatus; signedOutUsers: string[] }> {
  try {
    await deps.ddb.send(
      new UpdateCommand({
        TableName: deps.tenantsTable,
        Key: { pk: `TENANT#${tenantId}` },
        UpdateExpression: "SET #status = :status",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":status": status },
      }),
    );
  } catch (err) {
    if ((err as { name?: string }).name === "ConditionalCheckFailedException") throw new TenantNotFoundError(tenantId);
    throw err;
  }

  const signedOutUsers: string[] = [];
  if (status === "blocked") {
    const users = await findTenantUsers(deps.cognito, deps.userPoolId, tenantId);
    for (const user of users) {
      if (!user.Username) continue;
      await deps.cognito.send(new AdminUserGlobalSignOutCommand({ UserPoolId: deps.userPoolId, Username: user.Username }));
      signedOutUsers.push(user.Username);
      deps.onSignedOut?.(user.Username);
    }
  }
  return { status, signedOutUsers };
}
