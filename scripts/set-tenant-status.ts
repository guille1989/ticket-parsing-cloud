// Script administrativo — bloquea o desbloquea un tenant. La lógica (incluido
// el cierre de sesiones al bloquear) vive en `lib/tenantStatus.ts`, compartida
// con la consola de operador (`npm run admin`).
//
// Uso:
//   TENANTS_TABLE=... USER_POOL_ID=... npx tsx scripts/set-tenant-status.ts \
//     --tenant <tenantId> --status blocked
//   TENANTS_TABLE=... USER_POOL_ID=... npx tsx scripts/set-tenant-status.ts \
//     --tenant <tenantId> --status active
import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

import { isTenantStatus, setTenantStatus } from "./lib/tenantStatus.js";

function requireArg(name: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) {
    throw new Error(`falta --${name}`);
  }
  return value;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`falta la variable de entorno ${name}`);
  }
  return value;
}

async function main(): Promise<void> {
  const tenantId = requireArg("tenant");
  const status = requireArg("status");
  if (!isTenantStatus(status)) {
    throw new Error('--status debe ser "active" o "blocked"');
  }

  await setTenantStatus(
    {
      ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
      cognito: new CognitoIdentityProviderClient({}),
      tenantsTable: requireEnv("TENANTS_TABLE"),
      userPoolId: requireEnv("USER_POOL_ID"),
      onSignedOut: (username) => console.log(`Sesión activa cerrada para ${username}.`),
    },
    tenantId,
    status,
  );

  console.log(`Tenant ${tenantId} ahora está "${status}".`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
