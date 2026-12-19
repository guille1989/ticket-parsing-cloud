import { execFileSync } from "node:child_process";

import { APIGatewayClient } from "@aws-sdk/client-api-gateway";
import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

import { createAdminData, type AdminTables, type OperatorIdentity } from "./data.js";

const STACK_NAME = "TicketParsingCloudStack";
const REGION = "us-east-1";

export interface ResolvedTables extends AdminTables {
  userPoolId?: string;
}

/**
 * Nombres de las tablas: `AGENTS_TABLE` / `TENANTS_TABLE` (y `TICKETS_TABLE`,
 * `USER_POOL_ID`) si están en el entorno; si no, los outputs del stack de
 * CloudFormation (mismo método que `seed-demo-tenant.ts`, con las credenciales
 * de AWS CLI del operador).
 */
export function resolveTables(): ResolvedTables {
  if (process.env.AGENTS_TABLE && process.env.TENANTS_TABLE) {
    return {
      agents: process.env.AGENTS_TABLE,
      tenants: process.env.TENANTS_TABLE,
      tickets: process.env.TICKETS_TABLE,
      userPoolId: process.env.USER_POOL_ID,
    };
  }
  const raw = execFileSync(
    "aws",
    ["cloudformation", "describe-stacks", "--stack-name", STACK_NAME, "--region", REGION, "--query", "Stacks[0].Outputs", "--output", "json"],
    { encoding: "utf-8", shell: process.platform === "win32" },
  );
  const outputs = Object.fromEntries((JSON.parse(raw) as Array<{ OutputKey: string; OutputValue: string }>).map((o) => [o.OutputKey, o.OutputValue]));
  if (!outputs.AgentsTableName || !outputs.TenantsTableName) throw new Error("el stack no tiene los outputs AgentsTableName / TenantsTableName");
  return { agents: outputs.AgentsTableName, tenants: outputs.TenantsTableName, tickets: outputs.TicketsTableName, userPoolId: outputs.UserPoolId };
}

/**
 * `sts get-caller-identity` con la AWS CLI: misma cadena de credenciales que el
 * SDK (variables de entorno, perfil por defecto) y sin sumar una dependencia
 * que movería las versiones del SDK que se empaquetan en los Lambdas.
 */
function callerIdentity(): OperatorIdentity {
  const raw = execFileSync("aws", ["sts", "get-caller-identity", "--region", REGION, "--output", "json"], {
    encoding: "utf-8",
    shell: process.platform === "win32",
  });
  const identity = JSON.parse(raw) as { Arn?: string; Account?: string; UserId?: string };
  if (!identity.Arn || !identity.Account || !identity.UserId) throw new Error("sts get-caller-identity no devolvió la identidad");
  return { arn: identity.Arn, account: identity.Account, userId: identity.UserId };
}

/** Solo lectura y diagnósticos (la CLI `agent-command`): sin identidad ni acciones. */
export function connectAdminData() {
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));
  return createAdminData(ddb, resolveTables());
}

/**
 * Consola completa (`npm run admin`): además de las tablas, obtiene la
 * identidad AWS de quien la corre (`sts get-caller-identity`), que firma cada
 * línea de auditoría. Si no se puede obtener, la consola no arranca.
 */
export function connectConsole() {
  const tables = resolveTables();
  if (!tables.tickets) throw new Error("falta la tabla de tickets (output TicketsTableName o TICKETS_TABLE)");
  if (!tables.userPoolId) throw new Error("falta el user pool de Cognito (output UserPoolId o USER_POOL_ID)");
  const operator = callerIdentity();

  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));
  const data = createAdminData(ddb, tables, undefined, {
    cognito: new CognitoIdentityProviderClient({ region: REGION }),
    apigw: new APIGatewayClient({ region: REGION }),
    userPoolId: tables.userPoolId,
    operator,
  });
  return { data, operator };
}
