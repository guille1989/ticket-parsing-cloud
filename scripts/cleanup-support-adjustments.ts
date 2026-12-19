/*
 * Limpieza de "notas de ajuste al documento soporte" (DC…, CreditNoteTypeCode 95)
 * que se guardaron por error como notas crédito de VENTA y restaban de las ventas
 * (DC88 restó 380 M en noviembre de 2026). Son ajustes a COMPRAS.
 *
 * Por defecto SOLO DIAGNOSTICA. Un ticket solo se considera candidato si su XML
 * crudo lo confirma (CreditNoteTypeCode 95): nunca se toca una nota crédito NE.
 *
 * Con --apply, por cada ticket: borra el objeto de analítica (S3/Athena), el XML
 * crudo y el ticket de DynamoDB (en ese orden, para que un reintento a medias
 * se pueda repetir). El Stream NO propaga borrados, por eso se hace explícito.
 *
 * Uso:
 *   npx tsx scripts/cleanup-support-adjustments.ts <tenantId>
 *   npx tsx scripts/cleanup-support-adjustments.ts <tenantId> --apply
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { DeleteCommand, DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";

import { deleteAnalyticsRows } from "../src/analytics/writeAnalyticsRows.js";
import { decodeXmlBytes, readUblIdentity, SUPPORT_ADJUSTMENT_TYPE_CODE } from "../src/parsing/ubl.js";

const REGION = "us-east-1";
const TICKETS_TABLE = process.env.TICKETS_TABLE ?? "TicketParsingCloudStack-TicketsTableB76A19AF-1RLLAB8N38KF6";
const ANALYTICS_BUCKET = process.env.ANALYTICS_BUCKET ?? "ticketparsingcloudstack-analyticsbucket39eaaeea-sw6jw1e3882n";
const RAW_BUCKET = process.env.RAW_BUCKET ?? "ticketparsingcloudstack-rawticketsbucket6ab163e9-gozelnd9h2h9";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));
const s3 = new S3Client({ region: REGION });

async function main(): Promise<void> {
  const tenantId = process.argv[2];
  if (!tenantId || tenantId.startsWith("--")) throw new Error("Uso: cleanup-support-adjustments.ts <tenantId> [--apply]");
  const apply = process.argv.includes("--apply");

  const tickets: Record<string, any>[] = [];
  let key: Record<string, unknown> | undefined;
  do {
    const r = await ddb.send(new QueryCommand({
      TableName: TICKETS_TABLE,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
      ExpressionAttributeValues: { ":pk": `TENANT#${tenantId}`, ":sk": "TICKET#" },
      ExclusiveStartKey: key,
    }));
    tickets.push(...(r.Items ?? []));
    key = r.LastEvaluatedKey;
  } while (key);

  const candidates = tickets.filter((t) => t.docType === "credit_note" && t.rawKind === "ubl" && t.rawS3Key);
  const confirmed: Record<string, any>[] = [];
  let skippedNe = 0;
  for (const t of candidates) {
    const raw = await s3.send(new GetObjectCommand({ Bucket: RAW_BUCKET, Key: t.rawS3Key }));
    const identity = readUblIdentity(decodeXmlBytes(Buffer.from(await raw.Body!.transformToByteArray())));
    if ("error" in identity || identity.typeCode !== SUPPORT_ADJUSTMENT_TYPE_CODE) {
      skippedNe++;
      continue;
    }
    confirmed.push(t);
  }

  confirmed.sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
  const sum = confirmed.reduce((s, t) => s + (t.total as number), 0);
  console.log(`tenant ${tenantId}: ${candidates.length} notas crédito revisadas, ${skippedNe} son de venta (NE, no se tocan)`);
  console.log(`${confirmed.length} ajustes a documento soporte (tipo 95), suma ${sum.toLocaleString("es-CO")}:`);
  for (const t of confirmed) {
    console.log(`  ${t.documentNumber.padEnd(7)} ${t.capturedAt}  ${String(t.total).padStart(14)}  ref ${t.referencedDocument ?? "-"}`);
  }
  if (!apply) {
    console.log("\nDry-run: no se modificó nada. Repetir con --apply para borrar.");
    return;
  }
  for (const t of confirmed) {
    await deleteAnalyticsRows(ANALYTICS_BUCKET, tenantId, t.capturedAt, t.ticketId);
    await s3.send(new DeleteObjectCommand({ Bucket: RAW_BUCKET, Key: t.rawS3Key }));
    await ddb.send(new DeleteCommand({ TableName: TICKETS_TABLE, Key: { pk: t.pk, sk: t.sk } }));
  }
  console.log(`\nBorrados ${confirmed.length} tickets (DynamoDB + XML crudo + analítica).`);
}

main().catch((err) => {
  console.error("ERROR:", err instanceof Error ? err.message : err);
  process.exit(1);
});
