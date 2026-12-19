// Operaciones de la consola de operador sobre DynamoDB: vista general de los
// negocios con semáforo, agentes, lecturas, diagnósticos, bloquear/desbloquear,
// revocar agentes y la auditoría de esas acciones. Las usan el servidor local
// (`server.ts`) y la CLI (`../agent-command.ts`).
//
// Todo sale de DynamoDB, nunca de Athena (spec 2026-12-19, criterio F1-6), y
// solo cuando el operador lo pide: no hay sondeo en el servidor.
//
// Se escribe directo en las tablas con las credenciales de AWS del operador —
// no hay endpoint público para pedir diagnósticos ni para bloquear a propósito
// (ver `src/agents/commandCatalog.ts`).
import { randomBytes } from "node:crypto";

import type { APIGatewayClient } from "@aws-sdk/client-api-gateway";
import type { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { GetCommand, PutCommand, QueryCommand, ScanCommand, type DynamoDBDocumentClient, type QueryCommandInput } from "@aws-sdk/lib-dynamodb";

import { localDate } from "../../src/advisor/localTime.js";
import { OTA_GLOBAL_KEY } from "../../src/agents/otaPolicy.js";
import {
  COMMAND_MAX_AGE_MS,
  COMMAND_TTL_SECONDS,
  DIAGNOSTIC_SCRIPTS,
  isDiagnosticScriptId,
  newCommandId,
} from "../../src/agents/commandCatalog.js";
import { agentKey, commandKey, commandSkPrefix } from "../../src/shared/dynamo.js";
import type { AgentCommandRecord, AgentRecord, TenantRecord, TicketRecord, TicketStatus } from "../../src/shared/types.js";
import { isValidTimeZone } from "../../src/widgets/fields.js";
import { executeAgentDeletion, LIVE_WINDOW_MS, planAgentDeletion, type AgentDeletionPlan, type DeleteAgentDeps } from "../lib/deleteAgent.js";
import { setTenantStatus, TenantNotFoundError } from "../lib/tenantStatus.js";
import {
  buildSchedule,
  computeHealth,
  evaluateHours,
  HISTORY_DAYS,
  MIN_DIAGNOSTIC_VERSION,
  MIN_OTA_VERSION,
  MIN_REMOTE_ACTIONS_VERSION,
  ONLINE_WINDOW_MS,
  versionAtLeast,
  type Health,
  type StatusCounts,
  type UsualSchedule,
} from "./health.js";

export { MIN_DIAGNOSTIC_VERSION, MIN_OTA_VERSION, MIN_REMOTE_ACTIONS_VERSION, ONLINE_WINDOW_MS, versionAtLeast };

export interface AdminTables {
  agents: string;
  tenants: string;
  /** Tickets: lecturas, conteos y horario habitual. Sin ella la vista general no funciona. */
  tickets?: string;
}

/** Identidad AWS de quien corre la consola (`sts:GetCallerIdentity` al arrancar). */
export interface OperatorIdentity {
  arn: string;
  account: string;
  userId: string;
}

/** Lo que hace falta para las acciones que escriben (bloquear, desbloquear, revocar). La CLI no lo pasa. */
export interface AdminActionDeps {
  cognito: CognitoIdentityProviderClient;
  apigw: APIGatewayClient;
  userPoolId: string;
  operator: OperatorIdentity;
}

export class AdminError extends Error {
  constructor(readonly status: number, message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

/** Mismo respaldo que el advisor (`DEFAULT_TIME_ZONE` en src/advisor/runner.ts): los negocios sin zona están en Colombia. */
const DEFAULT_TIME_ZONE = "America/Bogota";
const MAX_OPEN_COMMANDS = 5;
const STATUSES: TicketStatus[] = ["parsed", "needs_review", "failed", "pending", "discarded"];
const DAY_MS = 86_400_000;
const SCHEDULE_CACHE_MS = 60 * 60 * 1000;
const MAX_REASON_CHARS = 300;
export const DEFAULT_READINGS_LIMIT = 50;
export const MAX_READINGS_LIMIT = 200;

/**
 * Elige un elemento por id exacto, prefijo de id o parte del nombre (sin
 * mayúsculas ni acentos). Si hay más de uno o ninguno, falla diciendo cuáles
 * son — la CLI lo usa para no obligar a copiar UUIDs.
 */
export function pickOne<T>(items: T[], query: string, id: (item: T) => string, name: (item: T) => string, what: string): T {
  const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const q = fold(query);
  const exact = items.filter((i) => id(i) === query);
  const matches = exact.length ? exact : items.filter((i) => id(i).startsWith(query) || fold(name(i)).includes(q));
  if (matches.length === 1) return matches[0] as T;
  const options = (matches.length ? matches : items).map((i) => `  - ${name(i)} (${id(i)})`).join("\n");
  throw new AdminError(
    matches.length ? 409 : 404,
    matches.length ? `"${query}" coincide con varios ${what}:\n${options}` : `ningún ${what} coincide con "${query}". Disponibles:\n${options}`,
  );
}

/** Nombre tecleado en una confirmación: sin distinguir mayúsculas e ignorando espacios al inicio y al final. */
export function sameName(typed: unknown, expected: string): boolean {
  return typeof typed === "string" && typed.trim().toLocaleLowerCase("es") === expected.trim().toLocaleLowerCase("es");
}

export interface TenantSummary {
  tenantId: string;
  businessName: string;
  status: string;
  createdAt?: string;
}

export interface AgentCapability {
  available: boolean;
  /** Versión mínima del agente para esta capacidad. */
  requires: string;
  /** Por qué no está disponible (solo si `available` es false). */
  reason?: string;
}

export interface AgentSummary {
  agentId: string;
  name: string;
  version?: string;
  lastSeenAt?: string;
  location?: AgentRecord["location"];
  online: boolean;
  /** `false` = versión sin la capacidad: un pedido se quedaría esperando para siempre. */
  canDiagnose: boolean;
  minutesSinceSeen: number | null;
  createdAt?: string;
  updateStatus?: AgentRecord["updateStatus"];
  updateStatusAt?: string;
  updateError?: string;
  /** Versión fijada para este agente; ausente = hereda la global. */
  desiredVersion?: string;
  /** La que le pide hoy la nube por OTA (fijada o global); ausente = OTA apagada. */
  effectiveDesiredVersion?: string;
  capabilities: {
    diagnostics: AgentCapability;
    ota: AgentCapability;
    /** Pausar / desinstalar en remoto: Fase 2, todavía no existe en ningún agente. */
    pauseUninstall: AgentCapability;
  };
  /** Revocar se niega si reportó hace menos de 15 min; esto es desde cuándo se puede. */
  revocableAt?: string;
  /** Tamaño de la cola local: el heartbeat no lo trae (ver informe del Paso 0). */
  queue: { available: false };
}

export interface TenantOverview {
  tenantId: string;
  businessName: string;
  status: "active" | "blocked";
  createdAt?: string;
  timeZone: string;
  /** "tenant" = configurada en el negocio; "default" = no tiene y se asume America/Bogota. */
  timeZoneSource: "tenant" | "default";
  agentsOnline: number;
  agentsTotal: number;
  oldestAgentVersion?: string;
  lastTicketAt?: string;
  lastTicketStatus?: TicketStatus;
  counts: { "24h": StatusCounts; "7d": StatusCounts };
  health: Health;
  /** Último bloqueo registrado en la auditoría (los bloqueos hechos con el script no quedan). */
  blockedInfo?: { at: string; by: string; reason?: string };
}

export type AuditAction = "block" | "unblock" | "revoke_agent";
export type AuditResult = "ok" | "rejected" | "error";

export interface AuditEntry {
  auditId: string;
  tenantId: string;
  at: string;
  actor: string;
  action: AuditAction;
  target: { type: "tenant" | "agent"; id: string; name?: string };
  result: AuditResult;
  detail?: string;
  reason?: string;
}

export interface Reading {
  ticketId: string;
  capturedAt: string;
  /** Fecha y hora en la zona del negocio. */
  localDate: string;
  localTime: string;
  agentId?: string;
  agentName?: string;
  port: string;
  rawKind: NonNullable<TicketRecord["rawKind"]>;
  docType: NonNullable<TicketRecord["docType"]>;
  documentNumber?: string;
  status: TicketStatus;
  total?: number;
  parsedBy?: TicketRecord["parsedBy"];
  failReason?: string;
  customerName?: string;
  itemsCount?: number;
}

const emptyCounts = (): StatusCounts => ({ parsed: 0, needs_review: 0, failed: 0, pending: 0, discarded: 0, total: 0 });

function oldestVersion(versions: Array<string | undefined>): string | undefined {
  const known = versions.filter((v): v is string => !!v);
  return known.reduce<string | undefined>((oldest, v) => (!oldest || !versionAtLeast(v, oldest) ? v : oldest), undefined);
}

function localTimeOf(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(instant);
}

export function createAdminData(
  ddb: DynamoDBDocumentClient,
  tables: AdminTables,
  clock: () => Date = () => new Date(),
  actions?: AdminActionDeps,
) {
  const scheduleCache = new Map<string, { at: number; timeZone: string; schedule: UsualSchedule | undefined }>();

  function ticketsTable(): string {
    if (!tables.tickets) throw new AdminError(500, "falta el nombre de la tabla de tickets (TICKETS_TABLE)");
    return tables.tickets;
  }

  function requireActions(): AdminActionDeps {
    if (!actions) throw new AdminError(503, "acciones no disponibles: la consola arrancó sin identidad AWS");
    return actions;
  }

  async function queryAll<T>(input: QueryCommandInput): Promise<T[]> {
    const items: T[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await ddb.send(new QueryCommand({ ...input, ExclusiveStartKey: exclusiveStartKey }));
      items.push(...((page.Items ?? []) as T[]));
      exclusiveStartKey = page.LastEvaluatedKey;
    } while (exclusiveStartKey);
    return items;
  }

  async function scanTenants(): Promise<TenantRecord[]> {
    const items: TenantRecord[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await ddb.send(new ScanCommand({ TableName: tables.tenants, ExclusiveStartKey: exclusiveStartKey }));
      items.push(...((page.Items ?? []) as TenantRecord[]));
      exclusiveStartKey = page.LastEvaluatedKey;
    } while (exclusiveStartKey);
    return items.filter((t) => typeof t.tenantId === "string");
  }

  async function listTenants(): Promise<TenantSummary[]> {
    return (await scanTenants())
      .map((t) => ({
        tenantId: t.tenantId,
        businessName: t.businessName ?? "(sin nombre)",
        status: t.status ?? "active",
        createdAt: t.createdAt,
      }))
      .sort((a, b) => a.businessName.localeCompare(b.businessName));
  }

  async function getTenant(tenantId: string): Promise<TenantRecord> {
    const result = await ddb.send(new GetCommand({ TableName: tables.tenants, Key: { pk: `TENANT#${tenantId}` } }));
    if (!result.Item) throw new AdminError(404, "negocio no encontrado");
    return result.Item as TenantRecord;
  }

  function timeZoneOf(tenant: TenantRecord): { timeZone: string; timeZoneSource: "tenant" | "default" } {
    const zone = tenant.advisor?.timeZone;
    return zone && isValidTimeZone(zone) ? { timeZone: zone, timeZoneSource: "tenant" } : { timeZone: DEFAULT_TIME_ZONE, timeZoneSource: "default" };
  }

  /** Versión deseada global de OTA (`OTA#GLOBAL`); ausente = OTA apagada. */
  async function loadOtaGlobal(): Promise<string | undefined> {
    const result = await ddb.send(new GetCommand({ TableName: tables.agents, Key: OTA_GLOBAL_KEY }));
    const version = (result.Item as { desiredVersion?: unknown } | undefined)?.desiredVersion;
    return typeof version === "string" && version.trim() ? version.trim() : undefined;
  }

  function toAgentSummary(a: AgentRecord, now: number, globalDesired?: string): AgentSummary {
    const seen = a.lastSeenAt ? Date.parse(a.lastSeenAt) : NaN;
    const live = !Number.isNaN(seen) && now - seen <= LIVE_WINDOW_MS;
    const diagnostics = versionAtLeast(a.version, MIN_DIAGNOSTIC_VERSION);
    const ota = versionAtLeast(a.version, MIN_OTA_VERSION);
    const remote = versionAtLeast(a.version, MIN_REMOTE_ACTIONS_VERSION);
    const effective = a.desiredVersion?.trim() || globalDesired;
    return {
      agentId: a.agentId,
      name: a.name,
      version: a.version,
      lastSeenAt: a.lastSeenAt,
      location: a.location,
      online: !Number.isNaN(seen) && now - seen <= ONLINE_WINDOW_MS,
      canDiagnose: diagnostics,
      minutesSinceSeen: Number.isNaN(seen) ? null : Math.max(0, Math.round((now - seen) / 60_000)),
      createdAt: a.createdAt,
      updateStatus: a.updateStatus,
      updateStatusAt: a.updateStatusAt,
      updateError: a.updateError,
      desiredVersion: a.desiredVersion,
      ...(effective ? { effectiveDesiredVersion: effective } : {}),
      capabilities: {
        diagnostics: diagnostics
          ? { available: true, requires: MIN_DIAGNOSTIC_VERSION }
          : { available: false, requires: MIN_DIAGNOSTIC_VERSION, reason: `requiere ${MIN_DIAGNOSTIC_VERSION} o superior` },
        ota: ota
          ? { available: true, requires: MIN_OTA_VERSION }
          : { available: false, requires: MIN_OTA_VERSION, reason: `requiere ${MIN_OTA_VERSION} o superior; actualizar a mano (TeamViewer o en sitio)` },
        pauseUninstall: remote
          ? { available: false, requires: MIN_REMOTE_ACTIONS_VERSION, reason: "llega en la Fase 2 de la consola" }
          : { available: false, requires: MIN_REMOTE_ACTIONS_VERSION, reason: `requiere ${MIN_REMOTE_ACTIONS_VERSION} o superior; actualizar por OTA` },
      },
      ...(live ? { revocableAt: new Date(seen + LIVE_WINDOW_MS).toISOString() } : {}),
      queue: { available: false },
    };
  }

  async function listAgentRecords(tenantId: string): Promise<AgentRecord[]> {
    const result = await ddb.send(new QueryCommand({
      TableName: tables.agents,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: { ":pk": `TENANT#${tenantId}`, ":prefix": "AGENT#" },
    }));
    return (result.Items ?? []) as AgentRecord[];
  }

  async function listAgents(tenantId: string, globalDesired?: string): Promise<AgentSummary[]> {
    const now = clock().getTime();
    return (await listAgentRecords(tenantId))
      .map((a) => toAgentSummary(a, now, globalDesired))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Conteo de agents por `version` reportada (métrica base Fase 0). */
  function versionCounts(agents: AgentSummary[]): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const agent of agents) {
      const key = agent.version?.trim() || "(sin versión)";
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  }

  // ---------- tickets ----------

  /** `Select: COUNT` sobre el índice de estado (gsi1sk = capturedAt), acotado por fecha. */
  async function countByStatus(tenantId: string, sinceIso: string): Promise<StatusCounts> {
    const counts = emptyCounts();
    await Promise.all(STATUSES.map(async (status) => {
      let exclusiveStartKey: Record<string, unknown> | undefined;
      let count = 0;
      do {
        const page = await ddb.send(new QueryCommand({
          TableName: ticketsTable(),
          IndexName: "status-index",
          KeyConditionExpression: "gsi1pk = :gsi1pk AND gsi1sk >= :since",
          ExpressionAttributeValues: { ":gsi1pk": `TENANT#${tenantId}#STATUS#${status}`, ":since": sinceIso },
          Select: "COUNT",
          ExclusiveStartKey: exclusiveStartKey,
        }));
        count += page.Count ?? 0;
        exclusiveStartKey = page.LastEvaluatedKey;
      } while (exclusiveStartKey);
      counts[status] = count;
    }));
    counts.total = STATUSES.reduce((sum, s) => sum + counts[s], 0);
    return counts;
  }

  async function lastTicket(tenantId: string): Promise<TicketRecord | undefined> {
    const result = await ddb.send(new QueryCommand({
      TableName: ticketsTable(),
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: { ":pk": `TENANT#${tenantId}`, ":prefix": "TICKET#" },
      ProjectionExpression: "capturedAt, #status",
      ExpressionAttributeNames: { "#status": "status" },
      ScanIndexForward: false,
      Limit: 1,
    }));
    return result.Items?.[0] as TicketRecord | undefined;
  }

  /** Horario habitual de los últimos 28 días; se guarda en memoria 1 h (cambia despacio). */
  async function loadSchedule(tenantId: string, timeZone: string): Promise<UsualSchedule | undefined> {
    const now = clock();
    const cached = scheduleCache.get(tenantId);
    if (cached && cached.timeZone === timeZone && now.getTime() - cached.at < SCHEDULE_CACHE_MS) return cached.schedule;
    // Un día de margen para cubrir el desfase de la zona horaria; `buildSchedule` recorta por fecha local.
    const since = new Date(now.getTime() - (HISTORY_DAYS + 1) * DAY_MS).toISOString();
    const rows = await queryAll<{ capturedAt: string }>({
      TableName: ticketsTable(),
      KeyConditionExpression: "pk = :pk AND sk BETWEEN :since AND :until",
      ExpressionAttributeValues: { ":pk": `TENANT#${tenantId}`, ":since": `TICKET#${since}`, ":until": "TICKET#\uffff" },
      ProjectionExpression: "capturedAt",
    });
    const schedule = buildSchedule(rows.map((r) => r.capturedAt), now, timeZone);
    scheduleCache.set(tenantId, { at: now.getTime(), timeZone, schedule });
    return schedule;
  }

  // ---------- auditoría ----------

  async function writeAudit(tenantId: string, entry: Omit<AuditEntry, "auditId" | "tenantId" | "at" | "actor">): Promise<AuditEntry> {
    const at = clock().toISOString();
    const auditId = `${at}#${randomBytes(3).toString("hex")}`;
    const record: AuditEntry = {
      auditId,
      tenantId,
      at,
      actor: actions?.operator.arn ?? "(desconocido)",
      action: entry.action,
      target: entry.target,
      result: entry.result,
      ...(entry.detail ? { detail: entry.detail } : {}),
      ...(entry.reason ? { reason: entry.reason } : {}),
    };
    // Mismo pk que los agentes del negocio (la tabla Tenants no tiene sort key). Sin TTL: es un registro.
    await ddb.send(new PutCommand({
      TableName: tables.agents,
      Item: { pk: `TENANT#${tenantId}`, sk: `AUDIT#${auditId}`, ...record },
      ConditionExpression: "attribute_not_exists(pk)",
    }));
    return record;
  }

  async function listAudit(tenantId: string, limit = 50): Promise<AuditEntry[]> {
    const result = await ddb.send(new QueryCommand({
      TableName: tables.agents,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: { ":pk": `TENANT#${tenantId}`, ":prefix": "AUDIT#" },
      ScanIndexForward: false, // más recientes primero
      Limit: Math.min(Math.max(1, Math.floor(limit) || 50), 200),
    }));
    return ((result.Items ?? []) as Array<AuditEntry & { pk?: string; sk?: string }>).map(({ pk: _pk, sk: _sk, ...entry }) => entry);
  }

  // ---------- vista general ----------

  async function buildOverview(tenant: TenantRecord, globalDesired: string | undefined): Promise<{ overview: TenantOverview; agents: AgentSummary[] }> {
    const now = clock();
    const { timeZone, timeZoneSource } = timeZoneOf(tenant);
    const status = tenant.status === "blocked" ? "blocked" : "active";
    const [records, last, counts24h, counts7d, schedule, audit] = await Promise.all([
      listAgentRecords(tenant.tenantId),
      lastTicket(tenant.tenantId),
      countByStatus(tenant.tenantId, new Date(now.getTime() - DAY_MS).toISOString()),
      countByStatus(tenant.tenantId, new Date(now.getTime() - 7 * DAY_MS).toISOString()),
      loadSchedule(tenant.tenantId, timeZone),
      status === "blocked" ? listAudit(tenant.tenantId, 20) : Promise.resolve([] as AuditEntry[]),
    ]);
    const agents = records.map((a) => toAgentSummary(a, now.getTime(), globalDesired)).sort((a, b) => a.name.localeCompare(b.name));
    const lastBlock = audit.find((e) => e.action === "block" && e.result === "ok");
    const blockedInfo = lastBlock ? { at: lastBlock.at, by: lastBlock.actor, ...(lastBlock.reason ? { reason: lastBlock.reason } : {}) } : undefined;

    const health = computeHealth({
      now,
      timeZone,
      status,
      agents: records,
      lastTicketAt: last?.capturedAt,
      counts24h,
      hours: evaluateHours(schedule, now, timeZone),
      blocked: blockedInfo,
    });

    return {
      agents,
      overview: {
        tenantId: tenant.tenantId,
        businessName: tenant.businessName ?? "(sin nombre)",
        status,
        createdAt: tenant.createdAt,
        timeZone,
        timeZoneSource,
        agentsOnline: agents.filter((a) => a.online).length,
        agentsTotal: agents.length,
        oldestAgentVersion: oldestVersion(agents.map((a) => a.version)),
        lastTicketAt: last?.capturedAt,
        lastTicketStatus: last?.status,
        counts: { "24h": counts24h, "7d": counts7d },
        health,
        ...(blockedInfo ? { blockedInfo } : {}),
      },
    };
  }

  const LEVEL_ORDER = { red: 0, yellow: 1, green: 2, blocked: 3 } as const;

  /** Todos los negocios con su semáforo: rojos primero, bloqueados al final. */
  async function tenantOverview(): Promise<{ generatedAt: string; source: "dynamodb"; tenants: TenantOverview[] }> {
    const [tenants, globalDesired] = await Promise.all([scanTenants(), loadOtaGlobal()]);
    const built = await Promise.all(tenants.filter((t) => t.signupState !== "provisioning").map((t) => buildOverview(t, globalDesired)));
    const overviews = built
      .map((b) => b.overview)
      .sort((a, b) => LEVEL_ORDER[a.health.level] - LEVEL_ORDER[b.health.level] || a.businessName.localeCompare(b.businessName));
    return { generatedAt: clock().toISOString(), source: "dynamodb", tenants: overviews };
  }

  async function tenantDetail(tenantId: string): Promise<TenantOverview & { agents: AgentSummary[] }> {
    const [tenant, globalDesired] = await Promise.all([getTenant(tenantId), loadOtaGlobal()]);
    const { overview, agents } = await buildOverview(tenant, globalDesired);
    return { ...overview, agents };
  }

  // ---------- lecturas ----------

  async function listReadings(
    tenantId: string,
    options: { status?: string; limit?: number } = {},
  ): Promise<{ timeZone: string; status: TicketStatus | null; limit: number; readings: Reading[]; hasMore: boolean; counts: { "24h": StatusCounts; "7d": StatusCounts } }> {
    const status = options.status || undefined;
    if (status !== undefined && !STATUSES.includes(status as TicketStatus)) {
      throw new AdminError(400, `estado inválido; se esperaba uno de: ${STATUSES.join(", ")}`);
    }
    const limit = options.limit === undefined ? DEFAULT_READINGS_LIMIT : Math.floor(options.limit);
    if (!Number.isFinite(limit) || limit < 1 || limit > MAX_READINGS_LIMIT) {
      throw new AdminError(400, `limit debe estar entre 1 y ${MAX_READINGS_LIMIT}`);
    }

    const tenant = await getTenant(tenantId);
    const { timeZone } = timeZoneOf(tenant);
    const now = clock();
    const query: QueryCommandInput = status
      ? {
          TableName: ticketsTable(),
          IndexName: "status-index",
          KeyConditionExpression: "gsi1pk = :gsi1pk",
          ExpressionAttributeValues: { ":gsi1pk": `TENANT#${tenantId}#STATUS#${status}` },
          ScanIndexForward: false,
          Limit: limit,
        }
      : {
          TableName: ticketsTable(),
          // El prefijo va en la condición de clave (como `read/handler.ts`): los DEDUP#/SELLER# no gastan cupo.
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: { ":pk": `TENANT#${tenantId}`, ":prefix": "TICKET#" },
          ScanIndexForward: false,
          Limit: limit,
        };
    const [page, records, counts24h, counts7d] = await Promise.all([
      ddb.send(new QueryCommand(query)),
      listAgentRecords(tenantId),
      countByStatus(tenantId, new Date(now.getTime() - DAY_MS).toISOString()),
      countByStatus(tenantId, new Date(now.getTime() - 7 * DAY_MS).toISOString()),
    ]);
    const names = new Map(records.map((a) => [a.agentId, a.name]));
    const readings = ((page.Items ?? []) as TicketRecord[]).map((t): Reading => {
      const at = new Date(t.capturedAt);
      return {
        ticketId: t.ticketId,
        capturedAt: t.capturedAt,
        localDate: localDate(at, timeZone),
        localTime: localTimeOf(at, timeZone),
        ...(t.agentId ? { agentId: t.agentId, agentName: names.get(t.agentId) ?? "(agente borrado)" } : {}),
        port: t.port,
        rawKind: t.rawKind ?? "text",
        docType: t.docType ?? "sale",
        ...(t.documentNumber ? { documentNumber: t.documentNumber } : {}),
        status: t.status,
        ...(typeof t.total === "number" ? { total: t.total } : {}),
        ...(t.parsedBy ? { parsedBy: t.parsedBy } : {}),
        ...(t.failReason ? { failReason: t.failReason } : {}),
        ...(t.customerName ? { customerName: t.customerName } : {}),
        ...(Array.isArray(t.items) ? { itemsCount: t.items.length } : {}),
      };
    });
    return { timeZone, status: (status as TicketStatus | undefined) ?? null, limit, readings, hasMore: !!page.LastEvaluatedKey, counts: { "24h": counts24h, "7d": counts7d } };
  }

  // ---------- acciones ----------

  function cleanReason(reason: unknown): string | undefined {
    if (reason === undefined || reason === null) return undefined;
    if (typeof reason !== "string") throw new AdminError(400, "el motivo tiene que ser texto");
    const trimmed = reason.trim();
    if (trimmed.length > MAX_REASON_CHARS) throw new AdminError(400, `el motivo no puede pasar de ${MAX_REASON_CHARS} caracteres`);
    return trimmed || undefined;
  }

  async function changeTenantStatus(tenantId: string, status: "active" | "blocked", rawReason?: unknown) {
    const deps = requireActions();
    const reason = cleanReason(rawReason);
    const tenant = await getTenant(tenantId);
    const action: AuditAction = status === "blocked" ? "block" : "unblock";
    const target = { type: "tenant" as const, id: tenantId, name: tenant.businessName };
    try {
      const result = await setTenantStatus({ ddb, cognito: deps.cognito, tenantsTable: tables.tenants, userPoolId: deps.userPoolId }, tenantId, status);
      const detail = status === "blocked" ? `sesiones cerradas: ${result.signedOutUsers.length}` : undefined;
      const audit = await writeAudit(tenantId, { action, target, result: "ok", detail, reason });
      return { tenantId, status, signedOutUsers: result.signedOutUsers.length, audit };
    } catch (err) {
      if (err instanceof TenantNotFoundError) throw new AdminError(404, "negocio no encontrado");
      const message = err instanceof Error ? err.message : String(err);
      await writeAudit(tenantId, { action, target, result: "error", detail: message, reason }).catch(() => undefined);
      throw new AdminError(502, `no se pudo ${status === "blocked" ? "bloquear" : "desbloquear"} el negocio: ${message}`);
    }
  }

  /** Bloquear: corta el login del dashboard y la ingesta, y cierra las sesiones abiertas (como `set-tenant-status`). */
  const blockTenant = (tenantId: string, reason?: unknown) => changeTenantStatus(tenantId, "blocked", reason);
  const unblockTenant = (tenantId: string, reason?: unknown) => changeTenantStatus(tenantId, "active", reason);

  /**
   * Revocar un agente (lógica de `delete-agent`: plan → ejecutar): borra su
   * api-key, su registro y sus diagnósticos; NO lo desinstala de la PC. Exige
   * el nombre tecleado y se niega si reportó hace menos de 15 min. Todo intento
   * queda en la auditoría.
   */
  async function revokeAgent(tenantId: string, agentId: string, typedName: unknown) {
    const deps = requireActions();
    await getTenant(tenantId);
    const deleteDeps: DeleteAgentDeps = { ddb, apigw: deps.apigw, agentsTable: tables.agents, ticketsTable: tables.tickets };
    const now = clock();

    let plan: AgentDeletionPlan;
    try {
      plan = await planAgentDeletion(deleteDeps, tenantId, agentId, now);
    } catch (err) {
      const missing = err instanceof Error && /no existe/.test(err.message);
      await writeAudit(tenantId, {
        action: "revoke_agent",
        target: { type: "agent", id: agentId },
        result: missing ? "rejected" : "error",
        detail: missing ? "el agente no existe" : String(err instanceof Error ? err.message : err),
      });
      if (missing) throw new AdminError(404, "agente no encontrado");
      throw err;
    }
    const target = { type: "agent" as const, id: agentId, name: plan.name };

    if (!sameName(typedName, plan.name)) {
      await writeAudit(tenantId, { action: "revoke_agent", target, result: "rejected", detail: "el nombre escrito no coincide con el del agente" });
      throw new AdminError(400, "el nombre escrito no coincide con el del agente");
    }
    if (plan.live) {
      const revocableAt = new Date(Date.parse(plan.lastSeenAt!) + LIVE_WINDOW_MS).toISOString();
      await writeAudit(tenantId, {
        action: "revoke_agent",
        target,
        result: "rejected",
        detail: `reportó hace menos de ${LIVE_WINDOW_MS / 60000} min (último heartbeat ${plan.lastSeenAt}); se puede desde ${revocableAt}`,
      });
      throw new AdminError(
        409,
        `el agente reportó hace menos de ${LIVE_WINDOW_MS / 60000} min y sigue conectado: desinstálalo primero o espera`,
        { revocableAt, lastSeenAt: plan.lastSeenAt },
      );
    }

    try {
      await executeAgentDeletion(deleteDeps, plan);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await writeAudit(tenantId, { action: "revoke_agent", target, result: "error", detail: message }).catch(() => undefined);
      throw new AdminError(502, `no se pudo revocar el agente: ${message}`);
    }
    const detail = `api-key ${plan.apiKeyId ? "borrada" : "(no tenía)"}; diagnósticos borrados: ${plan.commandKeys.length}; tickets que conserva: ${plan.ticketCount ?? "?"}`;
    const audit = await writeAudit(tenantId, { action: "revoke_agent", target, result: "ok", detail });
    return {
      tenantId,
      agentId,
      name: plan.name,
      revoked: true,
      apiKeyDeleted: !!plan.apiKeyId,
      commandsDeleted: plan.commandKeys.length,
      ticketsKept: plan.ticketCount ?? null,
      audit,
    };
  }

  // ---------- diagnósticos ----------

  async function listCommands(tenantId: string, agentId: string, limit = 20): Promise<AgentCommandRecord[]> {
    const result = await ddb.send(new QueryCommand({
      TableName: tables.agents,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: { ":pk": `TENANT#${tenantId}`, ":prefix": commandSkPrefix(agentId) },
      ScanIndexForward: false, // más recientes primero
      Limit: limit,
    }));
    return (result.Items ?? []) as AgentCommandRecord[];
  }

  async function getCommand(tenantId: string, agentId: string, commandId: string): Promise<AgentCommandRecord | undefined> {
    const result = await ddb.send(new GetCommand({ TableName: tables.agents, Key: commandKey(tenantId, agentId, commandId) }));
    return result.Item as AgentCommandRecord | undefined;
  }

  /** Crea un pedido `pending`; el agente lo recibe en su próximo heartbeat (hasta ~1 min). */
  async function createCommand(tenantId: string, agentId: string, scriptId: unknown): Promise<AgentCommandRecord> {
    if (!isDiagnosticScriptId(scriptId)) throw new AdminError(400, "scriptId desconocido");

    const agent = await ddb.send(new GetCommand({ TableName: tables.agents, Key: agentKey(tenantId, agentId) }));
    if (!agent.Item) throw new AdminError(404, "agente no encontrado");

    const now = clock();
    const cutoff = new Date(now.getTime() - COMMAND_MAX_AGE_MS).toISOString();
    const open = (await listCommands(tenantId, agentId)).filter(
      (c) => (c.status === "pending" || c.status === "delivered") && c.createdAt >= cutoff,
    );
    if (open.length >= MAX_OPEN_COMMANDS) throw new AdminError(429, "hay demasiados diagnósticos sin resolver para este agente");

    const commandId = newCommandId(now.getTime());
    const record: AgentCommandRecord = {
      tenantId,
      agentId,
      commandId,
      scriptId,
      status: "pending",
      createdAt: now.toISOString(),
      ttl: Math.floor(now.getTime() / 1000) + COMMAND_TTL_SECONDS,
    };
    await ddb.send(new PutCommand({
      TableName: tables.agents,
      Item: { ...commandKey(tenantId, agentId, commandId), ...record },
      ConditionExpression: "attribute_not_exists(pk)",
    }));
    return record;
  }

  return {
    listTenants,
    listAgents,
    loadOtaGlobal,
    versionCounts,
    listCommands,
    getCommand,
    createCommand,
    tenantOverview,
    tenantDetail,
    listReadings,
    listAudit,
    blockTenant,
    unblockTenant,
    revokeAgent,
    whoami: () => actions?.operator,
    catalog: DIAGNOSTIC_SCRIPTS,
  };
}

export type AdminData = ReturnType<typeof createAdminData>;
