// Consola de operador, Fase 1 (spec 2026-12-19): semáforo, conteos, lecturas,
// bloquear/desbloquear, revocar y auditoría, sobre el DynamoDB en memoria del advisor.
import { request, createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { DeleteApiKeyCommand, type APIGatewayClient } from "@aws-sdk/client-api-gateway";
import { AdminUserGlobalSignOutCommand, ListUsersCommand, type CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { GetCommand, QueryCommand, ScanCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

import { createApp } from "../../scripts/admin-console/app";
import { createAdminData, sameName } from "../../scripts/admin-console/data";
import { buildSchedule, evaluateHours, zonedInstant } from "../../scripts/admin-console/health";
import { setTenantStatus } from "../../scripts/lib/tenantStatus";
import { createFakeDynamo } from "../advisor/fakeDynamo";

const TZ = "America/Bogota"; // UTC-5, sin horario de verano
const OPERATOR = { arn: "arn:aws:iam::000000000000:user/operador", account: "000000000000", userId: "AIDAEXAMPLE" };

/** Instante de una hora local de Bogotá. */
const bogota = (day: string, hh: number, mm = 0) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!, hh + 5, mm));
};
const minutesBefore = (d: Date, min: number) => new Date(d.getTime() - min * 60_000).toISOString();

function setup(initialNow: Date) {
  const fakes: Record<string, ReturnType<typeof createFakeDynamo>> = {
    Agents: createFakeDynamo(),
    Tenants: createFakeDynamo(),
    Tickets: createFakeDynamo(),
  };
  const sent: unknown[] = [];
  const ddb = {
    send: (command: any) => {
      sent.push(command);
      const table = command.input.TableName ?? Object.keys(command.input.RequestItems ?? {})[0];
      return fakes[table]!.send(command);
    },
  } as unknown as DynamoDBDocumentClient;

  const users = [
    { Username: "duena@alamo.test", Attributes: [{ Name: "custom:tenantId", Value: "t-alamo" }] },
    { Username: "otro@hotel.test", Attributes: [{ Name: "custom:tenantId", Value: "t-hotel" }] },
  ];
  const cognitoSend = jest.fn(async (command: unknown) => (command instanceof ListUsersCommand ? { Users: users } : {}));
  const apigwSend = jest.fn(async (_command: unknown) => ({}));
  const clock = { now: initialNow };
  const data = createAdminData(ddb, { agents: "Agents", tenants: "Tenants", tickets: "Tickets" }, () => clock.now, {
    cognito: { send: cognitoSend } as unknown as CognitoIdentityProviderClient,
    apigw: { send: apigwSend } as unknown as APIGatewayClient,
    userPoolId: "pool-1",
    operator: OPERATOR,
  });

  const put = (table: string, item: Record<string, unknown>) =>
    fakes[table]!.send(new (require("@aws-sdk/lib-dynamodb").PutCommand)({ TableName: table, Item: item }));
  const tenant = (tenantId: string, businessName: string, extra: Record<string, unknown> = {}) =>
    put("Tenants", { pk: `TENANT#${tenantId}`, tenantId, businessName, createdAt: "2026-09-03T17:56:03.276Z", advisor: { timeZone: TZ }, ...extra });
  const agent = (tenantId: string, agentId: string, name: string, extra: Record<string, unknown> = {}) =>
    put("Agents", { pk: `TENANT#${tenantId}`, sk: `AGENT#${agentId}`, tenantId, agentId, name, apiKeyId: `key-${agentId}`, createdAt: "2026-09-03T18:09:46.394Z", ...extra });
  let seq = 0;
  const ticket = (tenantId: string, capturedAt: string, status = "parsed", extra: Record<string, unknown> = {}) => {
    const ticketId = `tk${String(++seq).padStart(5, "0")}`;
    return put("Tickets", {
      pk: `TENANT#${tenantId}`, sk: `TICKET#${capturedAt}#${ticketId}`, gsi1pk: `TENANT#${tenantId}#STATUS#${status}`, gsi1sk: capturedAt,
      tenantId, ticketId, capturedAt, status, port: "folder", rawS3Key: "x", ...extra,
    });
  };
  return { data, fakes, sent, cognitoSend, apigwSend, clock, tenant, agent, ticket };
}

/**
 * Historial tipo distribuidor (Alamo): lunes a viernes 8:00–17:30 y sábados 8:00–12:30, un
 * ticket cada 30 min; domingos y festivos sin tickets. Del 2026-11-16 al 2026-12-15.
 */
async function seedDistributorHistory(ticket: ReturnType<typeof setup>["ticket"], tenantId: string, untilDay = "2026-12-15") {
  for (let d = new Date("2026-11-16T00:00:00Z"); d.toISOString().slice(0, 10) <= untilDay; d.setUTCDate(d.getUTCDate() + 1)) {
    const day = d.toISOString().slice(0, 10);
    const weekday = d.getUTCDay();
    if (weekday === 0 || day === "2026-12-08") continue;
    const lastHour = weekday === 6 ? 12.5 : 17.5;
    for (let h = 8; h <= lastHour; h += 0.5) {
      await ticket(tenantId, bogota(day, Math.floor(h), h % 1 ? 30 : 0).toISOString(), "parsed", { agentId: "a-srv" });
    }
  }
}

// ---------- horario habitual ----------

describe("horario habitual (tickets de 28 días, por día de semana)", () => {
  test("ventana por día de semana, intervalo y días no hábiles", () => {
    const times: string[] = [];
    for (let d = new Date("2026-11-16T00:00:00Z"); d < new Date("2026-12-16T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1)) {
      const day = d.toISOString().slice(0, 10);
      if (d.getUTCDay() === 0 || day === "2026-12-08") continue;
      const lastHour = d.getUTCDay() === 6 ? 12.5 : 17.5;
      for (let h = 8; h <= lastHour; h += 0.5) times.push(bogota(day, Math.floor(h), h % 1 ? 30 : 0).toISOString());
    }
    const schedule = buildSchedule(times, bogota("2026-12-16", 10, 30), TZ)!;
    expect(schedule.byWeekday[3]).toEqual({ open: 480, close: 1050, days: 4, intervalMin: 30 }); // miércoles 8:00–17:30
    expect(schedule.byWeekday[6]).toMatchObject({ open: 480, close: 750 }); // sábado 8:00–12:30
    expect(schedule.byWeekday[0]).toBeUndefined(); // domingo no hábil
  });

  test("con menos de 5 días de historial no hay horario: siempre en horario", () => {
    const now = bogota("2026-12-16", 3);
    expect(buildSchedule([bogota("2026-12-15", 9).toISOString()], now, TZ)).toBeUndefined();
    expect(evaluateHours(undefined, now, TZ)).toMatchObject({ alwaysInHours: true, inHours: true });
  });

  test("zonedInstant convierte hora local a UTC (también con horario de verano)", () => {
    expect(zonedInstant("2026-12-16", 8 * 60, TZ).toISOString()).toBe("2026-12-16T13:00:00.000Z");
    expect(zonedInstant("2026-07-01", 7 * 60, "Europe/Madrid").toISOString()).toBe("2026-07-01T05:00:00.000Z");
    expect(zonedInstant("2026-12-01", 7 * 60, "Europe/Madrid").toISOString()).toBe("2026-12-01T06:00:00.000Z");
  });
});

// ---------- semáforo ----------

describe("semáforo", () => {
  test("distribuidor de noche: verde, fuera de horario, con el próximo inicio", async () => {
    const now = bogota("2026-12-16", 23); // miércoles 23:00
    const env = setup(now);
    await env.tenant("t-alamo", "Distribuidora");
    await env.agent("t-alamo", "a-srv", "Servidor", { version: "0.7.1", lastSeenAt: bogota("2026-12-16", 19, 5).toISOString() });
    await seedDistributorHistory(env.ticket, "t-alamo");

    const detail = await env.data.tenantDetail("t-alamo");
    expect(detail.health).toMatchObject({ level: "green", outsideHours: true, nextExpectedStart: bogota("2026-12-17", 8).toISOString() });
    expect(detail.health.reason).toMatch(/^Fuera de horario; vuelve a abrir jue 17 dic, 8:00\. Que el agente no reporte es normal$/);
  });

  test("distribuidor sin heartbeat a media mañana de un día hábil: rojo, con su horario", async () => {
    const now = bogota("2026-12-16", 10, 30);
    const env = setup(now);
    await env.tenant("t-alamo", "Distribuidora");
    await env.agent("t-alamo", "a-srv", "Servidor", { version: "0.7.1", lastSeenAt: minutesBefore(now, 180) });
    await seedDistributorHistory(env.ticket, "t-alamo");

    const { health } = await env.data.tenantDetail("t-alamo");
    expect(health.level).toBe("red");
    expect(health.reason).toBe("Agente 'Servidor' v0.7.1 sin señal hace 3 h, dentro de su horario habitual (8:00–17:30)");
    expect(health.outsideHours).toBe(false);
  });

  test("domingo y festivo cuentan como fuera de horario", async () => {
    const env = setup(bogota("2026-12-13", 10, 30)); // domingo
    await env.tenant("t-alamo", "Distribuidora");
    await env.agent("t-alamo", "a-srv", "Servidor", { version: "0.7.1", lastSeenAt: bogota("2026-12-12", 13).toISOString() });
    await seedDistributorHistory(env.ticket, "t-alamo", "2026-12-12");
    expect((await env.data.tenantDetail("t-alamo")).health).toMatchObject({ level: "green", outsideHours: true });

    const holiday = setup(bogota("2026-12-08", 10, 30)); // martes festivo (Inmaculada Concepción)
    await holiday.tenant("t-alamo", "Distribuidora");
    await holiday.agent("t-alamo", "a-srv", "Servidor", { version: "0.7.1", lastSeenAt: bogota("2026-12-07", 17).toISOString() });
    await seedDistributorHistory(holiday.ticket, "t-alamo", "2026-12-07");
    const { health } = await holiday.data.tenantDetail("t-alamo");
    expect(health).toMatchObject({ level: "green", outsideHours: true, hours: { holidayToday: true } });
    expect(health.reason).toMatch(/^Hoy es festivo; vuelve a abrir mié 9 dic, 8:00/);
  });

  test("dentro de horario sin agentes: rojo", async () => {
    const env = setup(bogota("2026-12-16", 10, 30));
    await env.tenant("t-new", "Negocio nuevo");
    const { health } = await env.data.tenantDetail("t-new");
    expect(health).toMatchObject({ level: "red", reason: "Sin agentes registrados; 0 tickets desde el alta", hours: { alwaysInHours: true } });
  });

  test("hotel con agente 0.1.0 sin señal y sin tickets: rojo con el motivo de la spec", async () => {
    const env = setup(bogota("2026-12-19", 10));
    await env.tenant("t-hotel", "Hotel");
    await env.agent("t-hotel", "a-rec", "RECEPCION", { version: "0.1.0", lastSeenAt: "2026-09-06T07:03:02.776Z" });

    const { health } = await env.data.tenantDetail("t-hotel");
    expect(health.level).toBe("red");
    expect(health.reason).toBe("Agente 'RECEPCION' v0.1.0 sin señal desde 6 sept 2026; 0 tickets desde el alta");
    expect(health.reasons).toContain("Agente 'RECEPCION' v0.1.0 sin OTA ni diagnósticos remotos (requiere 0.6.0; actualizar a mano)");
  });

  test("bloqueado: nivel blocked, con el motivo del bloqueo y el estado de fondo", async () => {
    const env = setup(bogota("2026-12-19", 10));
    await env.tenant("t-hotel", "Hotel");
    await env.agent("t-hotel", "a-rec", "RECEPCION", { version: "0.1.0", lastSeenAt: "2026-09-06T07:03:02.776Z" });
    await env.data.blockTenant("t-hotel", "agente sin soporte");

    const { health, blockedInfo, status } = await env.data.tenantDetail("t-hotel");
    expect(status).toBe("blocked");
    expect(health.level).toBe("blocked");
    expect(health.reason).toBe("Bloqueado desde 19 dic 2026: agente sin soporte");
    expect(health.underlying).toMatchObject({ level: "red", reason: expect.stringMatching(/v0\.1\.0 sin señal desde .*; 0 tickets desde el alta$/) });
    expect(blockedInfo).toMatchObject({ by: OPERATOR.arn, reason: "agente sin soporte" });
  });

  test("failed > 20 % en 24 h: rojo; con poco volumen no", async () => {
    const now = bogota("2026-12-16", 23);
    const env = setup(now);
    await env.tenant("t1", "Restaurante");
    await env.agent("t1", "a1", "Caja", { version: "0.7.1", lastSeenAt: minutesBefore(now, 1) });
    for (let i = 0; i < 7; i++) await env.ticket("t1", minutesBefore(now, 60 + i), "parsed");
    for (let i = 0; i < 3; i++) await env.ticket("t1", minutesBefore(now, 90 + i), "failed");
    expect((await env.data.tenantDetail("t1")).health).toMatchObject({ level: "red", reason: "30 % de los tickets fallaron en 24 h (3 de 10)" });

    const few = setup(now);
    await few.tenant("t1", "Restaurante");
    await few.agent("t1", "a1", "Caja", { version: "0.7.1", lastSeenAt: minutesBefore(now, 1) });
    await few.ticket("t1", minutesBefore(now, 60), "failed");
    await few.ticket("t1", minutesBefore(now, 61), "parsed");
    expect((await few.data.tenantDetail("t1")).health.level).toBe("green");
  });

  test("amarillo: agente sin OTA y sin tickets en más de 2× su intervalo", async () => {
    const now = bogota("2026-12-16", 11, 30);
    const env = setup(now);
    await env.tenant("t-alamo", "Distribuidora");
    await env.agent("t-alamo", "a-srv", "Servidor", { version: "0.5.0", lastSeenAt: minutesBefore(now, 1) });
    await seedDistributorHistory(env.ticket, "t-alamo");
    await env.ticket("t-alamo", bogota("2026-12-16", 9).toISOString());

    const { health } = await env.data.tenantDetail("t-alamo");
    expect(health.level).toBe("yellow");
    expect([health.reason, ...health.reasons]).toEqual([
      "Agente 'Servidor' v0.5.0 sin OTA (requiere 0.6.0; actualizar a mano)",
      "Sin tickets hace 2 h 30 min; lo habitual es uno cada ~30 min",
    ]);
    expect(health.checks.queue).toEqual({ available: false, reason: "el heartbeat del agente no trae el tamaño de la cola local" });
  });

  test("un corte de pocos minutos en horario queda en amarillo, no en rojo", async () => {
    const now = bogota("2026-12-16", 10, 30);
    const env = setup(now);
    await env.tenant("t-alamo", "Distribuidora");
    await env.agent("t-alamo", "a-srv", "Servidor", { version: "0.7.1", lastSeenAt: minutesBefore(now, 6) });
    await seedDistributorHistory(env.ticket, "t-alamo");
    await env.ticket("t-alamo", minutesBefore(now, 5));
    expect((await env.data.tenantDetail("t-alamo")).health.level).toBe("yellow");
  });
});

// ---------- vista general, conteos y lecturas ----------

describe("vista general y lecturas", () => {
  test("conteos de 24 h y 7 d por estado, con COUNT sobre el índice de estado", async () => {
    const now = new Date("2026-12-19T15:00:00Z");
    const env = setup(now);
    await env.tenant("t1", "Restaurante");
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
    await env.ticket("t1", hoursAgo(1), "parsed");
    await env.ticket("t1", hoursAgo(2), "needs_review");
    await env.ticket("t1", hoursAgo(23), "failed");
    await env.ticket("t1", hoursAgo(30), "parsed");
    await env.ticket("t1", hoursAgo(24 * 6), "failed");
    await env.ticket("t1", hoursAgo(24 * 8), "parsed"); // fuera de los 7 d
    await env.ticket("t2", hoursAgo(1), "parsed"); // otro negocio

    const { counts } = await env.data.tenantDetail("t1");
    expect(counts["24h"]).toEqual({ parsed: 1, needs_review: 1, failed: 1, pending: 0, discarded: 0, total: 3 });
    expect(counts["7d"]).toEqual({ parsed: 2, needs_review: 1, failed: 2, pending: 0, discarded: 0, total: 5 });

    const countQueries = (env.sent as QueryCommand[]).filter((c) => c instanceof QueryCommand && c.input.Select === "COUNT");
    expect(countQueries.length).toBeGreaterThan(0);
    expect(countQueries.every((c) => c.input.IndexName === "status-index" && /gsi1sk >= :since/.test(c.input.KeyConditionExpression!))).toBe(true);
  });

  test("overview: todos los negocios, rojos primero y bloqueados al final; solo DynamoDB", async () => {
    const now = bogota("2026-12-16", 10, 30);
    const env = setup(now);
    await env.tenant("t-ok", "Bien");
    await env.agent("t-ok", "a1", "Caja", { version: "0.7.1", lastSeenAt: minutesBefore(now, 1) });
    await env.tenant("t-bad", "Caído");
    await env.agent("t-bad", "a2", "Caja", { version: "0.7.1", lastSeenAt: minutesBefore(now, 600) });
    await env.tenant("t-blk", "Apagado", { status: "blocked" });

    const overview = await env.data.tenantOverview();
    expect(overview.source).toBe("dynamodb");
    expect(overview.tenants.map((t) => [t.businessName, t.health.level])).toEqual([["Caído", "red"], ["Bien", "green"], ["Apagado", "blocked"]]);
    expect(overview.tenants[1]).toMatchObject({ agentsOnline: 1, agentsTotal: 1, oldestAgentVersion: "0.7.1", timeZone: TZ, timeZoneSource: "tenant" });
    // Criterio F1-6: solo lecturas de DynamoDB (nada de Athena ni escrituras).
    expect(env.sent.every((c) => c instanceof QueryCommand || c instanceof GetCommand || c instanceof ScanCommand)).toBe(true);
  });

  test("listReadings: últimos N con hora local, agente y conteos; filtro por estado", async () => {
    const now = new Date("2026-12-19T15:00:00Z");
    const env = setup(now);
    await env.tenant("t1", "Restaurante");
    await env.agent("t1", "a1", "Caja 1");
    await env.ticket("t1", "2026-12-19T13:55:00.000Z", "parsed", { agentId: "a1", rawKind: "ubl", docType: "credit_note", total: -5000, parsedBy: "deterministic", items: [{}, {}] });
    await env.ticket("t1", "2026-12-19T14:10:00.000Z", "failed", { agentId: "a1", failReason: "formato desconocido" });
    await env.ticket("t1", "2026-12-19T14:20:00.000Z", "parsed");
    await env.fakes.Tickets!.send(new (require("@aws-sdk/lib-dynamodb").PutCommand)({ TableName: "Tickets", Item: { pk: "TENANT#t1", sk: "DEDUP#abc" } }));

    const all = await env.data.listReadings("t1", { limit: 2 });
    expect(all.readings.map((r) => r.capturedAt)).toEqual(["2026-12-19T14:20:00.000Z", "2026-12-19T14:10:00.000Z"]);
    expect(all.hasMore).toBe(true);
    expect(all.readings[1]).toMatchObject({ localDate: "2026-12-19", localTime: "09:10", agentName: "Caja 1", status: "failed", failReason: "formato desconocido", rawKind: "text", docType: "sale" });
    expect(all.counts["24h"]).toMatchObject({ parsed: 2, failed: 1, total: 3 });

    const parsed = await env.data.listReadings("t1", { status: "parsed" });
    expect(parsed.readings).toHaveLength(2);
    expect(parsed.readings[1]).toMatchObject({ localTime: "08:55", rawKind: "ubl", docType: "credit_note", total: -5000, parsedBy: "deterministic", itemsCount: 2 });

    await expect(env.data.listReadings("t1", { status: "borrado" })).rejects.toMatchObject({ status: 400 });
    await expect(env.data.listReadings("t1", { limit: 500 })).rejects.toMatchObject({ status: 400 });
    await expect(env.data.listReadings("nadie")).rejects.toMatchObject({ status: 404 });
  });

  test("agentes: capacidades por versión real y desde cuándo se pueden revocar", async () => {
    const now = new Date("2026-12-19T15:00:00Z");
    const env = setup(now);
    await env.agent("t1", "a1", "Nuevo", { version: "0.7.1", lastSeenAt: minutesBefore(now, 1), updateStatus: "error", updateError: "sha256 no coincide" });
    await env.agent("t1", "a2", "Viejo", { version: "0.5.0", lastSeenAt: minutesBefore(now, 60) });
    const [nuevo, viejo] = await env.data.listAgents("t1", "0.7.1");
    expect(nuevo).toMatchObject({
      online: true,
      updateStatus: "error",
      updateError: "sha256 no coincide",
      effectiveDesiredVersion: "0.7.1",
      revocableAt: new Date(now.getTime() - 60_000 + 15 * 60_000).toISOString(),
      capabilities: { diagnostics: { available: true }, ota: { available: true }, pauseUninstall: { available: false, requires: "0.8.0" } },
    });
    expect(viejo).toMatchObject({
      online: false,
      minutesSinceSeen: 60,
      capabilities: { diagnostics: { available: true }, ota: { available: false, requires: "0.6.0" }, pauseUninstall: { reason: "requiere 0.8.0 o superior; actualizar por OTA" } },
    });
    expect(viejo!.revocableAt).toBeUndefined();
  });
});

// ---------- acciones y auditoría ----------

describe("bloquear y desbloquear", () => {
  test("mismo resultado que set-tenant-status, más una línea de auditoría con la identidad AWS", async () => {
    const env = setup(new Date("2026-12-19T15:00:00Z"));
    await env.tenant("t-alamo", "Distribuidora");

    const result = await env.data.blockTenant("t-alamo", "  pruebas  ");
    expect(result).toMatchObject({ tenantId: "t-alamo", status: "blocked", signedOutUsers: 1 });
    expect(env.fakes.Tenants!.get("TENANT#t-alamo", undefined as unknown as string)!.status).toBe("blocked");
    const signOuts = env.cognitoSend.mock.calls.map(([c]) => c).filter((c) => c instanceof AdminUserGlobalSignOutCommand) as AdminUserGlobalSignOutCommand[];
    expect(signOuts.map((c) => c.input)).toEqual([{ UserPoolId: "pool-1", Username: "duena@alamo.test" }]);

    // El script hace exactamente lo mismo sobre otra copia.
    const twin = setup(new Date("2026-12-19T15:00:00Z"));
    await twin.tenant("t-alamo", "Distribuidora");
    await setTenantStatus({ ddb: { send: (c: any) => twin.fakes.Tenants!.send(c) } as any, cognito: { send: twin.cognitoSend } as any, tenantsTable: "Tenants", userPoolId: "pool-1" }, "t-alamo", "blocked");
    expect(twin.fakes.Tenants!.get("TENANT#t-alamo", undefined as unknown as string)).toEqual(env.fakes.Tenants!.get("TENANT#t-alamo", undefined as unknown as string));

    env.clock.now = new Date("2026-12-19T15:05:00Z");
    await env.data.unblockTenant("t-alamo");
    expect(env.fakes.Tenants!.get("TENANT#t-alamo", undefined as unknown as string)!.status).toBe("active");
    expect(env.cognitoSend.mock.calls.filter(([c]) => c instanceof AdminUserGlobalSignOutCommand)).toHaveLength(1); // desbloquear no cierra sesiones

    const audit = await env.data.listAudit("t-alamo");
    expect(audit).toHaveLength(2);
    expect(audit[1]).toMatchObject({
      tenantId: "t-alamo", actor: OPERATOR.arn, action: "block", result: "ok", reason: "pruebas", detail: "sesiones cerradas: 1",
      target: { type: "tenant", id: "t-alamo", name: "Distribuidora" },
    });
    expect(audit[0]).toMatchObject({ action: "unblock", result: "ok", actor: OPERATOR.arn });
    expect((audit[0] as any).pk).toBeUndefined();
  });

  test("negocio inexistente: 404 sin tocar nada; motivo demasiado largo: 400", async () => {
    const env = setup(new Date("2026-12-19T15:00:00Z"));
    await expect(env.data.blockTenant("nadie")).rejects.toMatchObject({ status: 404 });
    expect(env.fakes.Agents!.items.size).toBe(0);
    await env.tenant("t1", "X");
    await expect(env.data.blockTenant("t1", "x".repeat(301))).rejects.toMatchObject({ status: 400 });
    expect(env.fakes.Tenants!.get("TENANT#t1", undefined as unknown as string)!.status).toBeUndefined();
  });

  test("si Cognito falla, queda auditado como error", async () => {
    const env = setup(new Date("2026-12-19T15:00:00Z"));
    await env.tenant("t-alamo", "Distribuidora");
    env.cognitoSend.mockRejectedValueOnce(new Error("AccessDenied"));
    await expect(env.data.blockTenant("t-alamo")).rejects.toMatchObject({ status: 502, message: expect.stringContaining("AccessDenied") });
    expect((await env.data.listAudit("t-alamo"))[0]).toMatchObject({ action: "block", result: "error", detail: "AccessDenied" });
  });
});

describe("revocar agente", () => {
  const NOW = new Date("2026-12-19T15:00:00Z");

  async function withAgent(lastSeenMinutesAgo: number) {
    const env = setup(NOW);
    await env.tenant("t-alamo", "Distribuidora");
    await env.agent("t-alamo", "a-srv", "Alamo02", { version: "0.7.1", lastSeenAt: minutesBefore(NOW, lastSeenMinutesAgo) });
    await env.fakes.Agents!.send(new (require("@aws-sdk/lib-dynamodb").PutCommand)({ TableName: "Agents", Item: { pk: "TENANT#t-alamo", sk: "CMD#a-srv#1", status: "done" } }));
    await env.ticket("t-alamo", minutesBefore(NOW, 900), "parsed", { agentId: "a-srv" });
    return env;
  }

  test("se niega con el nombre equivocado y lo audita", async () => {
    const env = await withAgent(60);
    await expect(env.data.revokeAgent("t-alamo", "a-srv", "Alamo01")).rejects.toMatchObject({ status: 400, message: "el nombre escrito no coincide con el del agente" });
    expect(env.fakes.Agents!.get("TENANT#t-alamo", "AGENT#a-srv")).toBeDefined();
    expect(env.apigwSend).not.toHaveBeenCalled();
    expect((await env.data.listAudit("t-alamo"))[0]).toMatchObject({ action: "revoke_agent", result: "rejected", actor: OPERATOR.arn, target: { id: "a-srv", name: "Alamo02" } });
  });

  test("se niega si reportó hace menos de 15 min, devuelve revocableAt y lo audita", async () => {
    const env = await withAgent(5);
    const revocableAt = new Date(NOW.getTime() - 5 * 60_000 + 15 * 60_000).toISOString();
    await expect(env.data.revokeAgent("t-alamo", "a-srv", "Alamo02")).rejects.toMatchObject({ status: 409, details: { revocableAt } });
    expect(env.fakes.Agents!.get("TENANT#t-alamo", "AGENT#a-srv")).toBeDefined();
    expect(env.apigwSend).not.toHaveBeenCalled();
    expect((await env.data.listAudit("t-alamo"))[0]).toMatchObject({ result: "rejected", detail: expect.stringContaining(revocableAt) });
  });

  test("con el nombre (sin mayúsculas ni espacios) y sin señal reciente: borra api-key, registro y diagnósticos; audita", async () => {
    const env = await withAgent(16);
    const result = await env.data.revokeAgent("t-alamo", "a-srv", "  alamo02 ");
    expect(result).toMatchObject({ revoked: true, apiKeyDeleted: true, commandsDeleted: 1, ticketsKept: 1 });
    expect(env.apigwSend.mock.calls.map(([c]) => c)).toEqual([expect.any(DeleteApiKeyCommand)]);
    expect((env.apigwSend.mock.calls[0]![0] as DeleteApiKeyCommand).input).toEqual({ apiKey: "key-a-srv" });
    expect(env.fakes.Agents!.get("TENANT#t-alamo", "AGENT#a-srv")).toBeUndefined();
    expect(env.fakes.Agents!.get("TENANT#t-alamo", "CMD#a-srv#1")).toBeUndefined();
    expect(env.fakes.Tickets!.items.size).toBe(1); // los tickets no se tocan
    expect((await env.data.listAudit("t-alamo"))[0]).toMatchObject({ action: "revoke_agent", result: "ok", actor: OPERATOR.arn });
  });

  test("agente inexistente: 404 auditado como rechazo", async () => {
    const env = await withAgent(60);
    await expect(env.data.revokeAgent("t-alamo", "zzz", "zzz")).rejects.toMatchObject({ status: 404 });
    expect((await env.data.listAudit("t-alamo"))[0]).toMatchObject({ result: "rejected", detail: "el agente no existe" });
  });

  test("sameName ignora mayúsculas y espacios de los extremos, no los del medio", () => {
    expect(sameName(" ALAMO02 ", "Alamo02")).toBe(true);
    expect(sameName("Alamo 02", "Alamo02")).toBe(false);
    expect(sameName(undefined, "Alamo02")).toBe(false);
  });
});

// ---------- rutas HTTP ----------

describe("rutas de la consola", () => {
  const NOW = new Date("2026-12-19T15:00:00Z");
  let env: ReturnType<typeof setup>;
  let server: Server;
  let port: number;
  let handler: ReturnType<typeof createApp>;

  beforeAll(async () => {
    server = createServer((req, res) => handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
  beforeEach(async () => {
    env = setup(NOW);
    handler = createApp(env.data, port, join(__dirname, "../../scripts/admin-console/index.html"));
    await env.tenant("t1", "Distribuidora");
    await env.agent("t1", "a1", "Alamo02", { version: "0.7.1", lastSeenAt: minutesBefore(NOW, 2) });
  });

  function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const base = method === "GET" ? {} : { Origin: `http://localhost:${port}`, "Content-Type": "application/json" };
    return new Promise<{ status: number; json: any }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers: { Host: `localhost:${port}`, ...base, ...headers } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined }));
      });
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  test("whoami, overview, detalle, lecturas y auditoría", async () => {
    expect((await call("GET", "/api/whoami")).json).toEqual(OPERATOR);
    const overview = await call("GET", "/api/overview");
    expect(overview.status).toBe(200);
    expect(overview.json.tenants[0]).toMatchObject({ tenantId: "t1", health: { level: expect.any(String) } });
    expect((await call("GET", "/api/tenants/t1")).json.tenant.agents[0]).toMatchObject({ name: "Alamo02", online: true });
    expect((await call("GET", "/api/tenants/t1/readings?status=failed&limit=10")).json).toMatchObject({ status: "failed", limit: 10, readings: [] });
    expect((await call("GET", "/api/tenants/t1/readings?limit=abc")).status).toBe(400);
    expect((await call("GET", "/api/tenants/t1/audit")).json).toEqual({ audit: [] });
    expect((await call("GET", "/api/tenants/nadie")).json).toEqual({ error: "negocio no encontrado" });
  });

  test("bloquear exige confirm y responde 200 con la auditoría", async () => {
    expect(await call("POST", "/api/tenants/t1/block", { reason: "x" })).toEqual({ status: 400, json: { error: "falta confirmar la acción (confirm: true)" } });
    const ok = await call("POST", "/api/tenants/t1/block", { confirm: true, reason: "pruebas" });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ status: "blocked", audit: { action: "block", result: "ok", actor: OPERATOR.arn, reason: "pruebas" } });
    expect((await call("POST", "/api/tenants/t1/unblock", { confirm: true })).json).toMatchObject({ status: "active" });
  });

  test("revocar exige el nombre; < 15 min responde 409 con revocableAt", async () => {
    expect((await call("POST", "/api/tenants/t1/agents/a1/revoke", {})).json).toEqual({ error: "escribe el nombre del agente para confirmar" });
    const live = await call("POST", "/api/tenants/t1/agents/a1/revoke", { typedName: "alamo02" });
    expect(live.status).toBe(409);
    expect(live.json).toMatchObject({ revocableAt: new Date(NOW.getTime() + 13 * 60_000).toISOString(), lastSeenAt: minutesBefore(NOW, 2) });
  });

  test("las acciones nuevas tienen las mismas defensas de origen y JSON", async () => {
    expect((await call("POST", "/api/tenants/t1/block", { confirm: true }, { Origin: "http://evil.example.com" })).status).toBe(403);
    expect((await call("POST", "/api/tenants/t1/agents/a1/revoke", { typedName: "Alamo02" }, { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await call("GET", "/api/overview", undefined, { Host: "evil.example.com" })).status).toBe(403);
    expect((await call("POST", "/api/tenants/t1/block", [1])).status).toBe(400);
    expect(env.fakes.Tenants!.get("TENANT#t1", undefined as unknown as string)!.status).toBeUndefined();
  });
});
