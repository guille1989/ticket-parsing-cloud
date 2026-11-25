/*
 * Recuperación de notas crédito de Alamo que el agente vio antes de la 0.7.1
 * (cuando las NE se ignoraban) y que ya no vuelve a mirar. Sube cada XML como
 * lo haría el agente: api-key de Alamo02, puerto "Carpeta UNFE", rawEncoding
 * "ubl", capturedAt = fecha del archivo, sin bloques <cac:Contact>.
 * La nube deduplica por (emisor, número): reintentar no cuenta dos veces.
 *
 * Uso: npx tsx scripts/backfill-alamo-ne.ts <carpeta> [--apply]
 */
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { APIGatewayClient, GetApiKeyCommand } from "@aws-sdk/client-api-gateway";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { resolveTables } from "./admin-console/aws.js";
import { decodeXmlBytes, readUblIdentity } from "../src/parsing/ubl.js";

const REGION = "us-east-1";
const API = "https://uqa4ti7fwi.execute-api.us-east-1.amazonaws.com/prod/tickets";
const TENANT_ID = "05a203e9-4140-46f9-abbf-790b42849e72";
const AGENT_NAME = "Alamo02";
const PORT = "Carpeta UNFE";

const stripContactBlocks = (t: string) => t.replace(/<((?:[\w.-]+:)?)Contact\b[^>]*>[\s\S]*?<\/\1Contact\s*>/g, "");

async function main(): Promise<void> {
  const dir = process.argv[2];
  const apply = process.argv.includes("--apply");
  if (!dir) throw new Error("uso: backfill-alamo-ne.ts <carpeta> [--apply]");
  const tables = resolveTables();
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

  const agents = await ddb.send(new QueryCommand({ TableName: tables.agents, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": `TENANT#${TENANT_ID}` } }));
  const agent = (agents.Items ?? []).find((a) => a.name === AGENT_NAME && a.apiKeyId);
  if (!agent) throw new Error(`no encontré ${AGENT_NAME} con apiKeyId`);

  const files = readdirSync(dir).filter((f) => /^01001NE\d+\.xml$/i.test(f)).sort();
  console.log(`${files.length} XML · agente ${agent.name} (${agent.agentId}) · ${apply ? "APLICANDO" : "en seco"}`);
  let apiKey = "";
  if (apply) {
    const { value } = await new APIGatewayClient({ region: REGION }).send(new GetApiKeyCommand({ apiKey: agent.apiKeyId, includeValue: true }));
    if (!value) throw new Error("sin valor de api-key");
    apiKey = value;
  }
  for (const f of files) {
    const bytes = readFileSync(join(dir, f));
    const id = readUblIdentity(decodeXmlBytes(bytes));
    if ("error" in id || id.kind !== "credit_note") { console.log(`${f}: SALTADO (${"error" in id ? id.error : "no es nota crédito"})`); continue; }
    const capturedAt = statSync(join(dir, f)).mtime.toISOString();
    const rawBase64 = Buffer.from(stripContactBlocks(bytes.toString("latin1")), "latin1").toString("base64");
    const line = `${id.documentNumber} ${capturedAt} ref ${id.referencedDocument ?? "-"}`;
    if (!apply) { console.log(`${line}  (listo)`); continue; }
    const res = await fetch(API, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify({ ticketId: randomUUID(), port: PORT, capturedAt, rawEncoding: "ubl", rawBase64 }),
    });
    console.log(`${line}  HTTP ${res.status} ${(await res.text()).slice(0, 120)}`);
  }
}

main().catch((err) => { console.error("ERROR:", err instanceof Error ? err.message : err); process.exit(1); });
