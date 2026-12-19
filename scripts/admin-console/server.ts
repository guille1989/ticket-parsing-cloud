// Consola local de operador: vista general de los negocios con semáforo,
// agentes, lecturas, diagnósticos de solo lectura (PowerShell del catálogo del
// agente), bloquear/desbloquear negocios, revocar agentes y la auditoría de
// esas acciones.
//
// Solo escucha en 127.0.0.1 y usa las credenciales de AWS de quien la corre
// (las mismas de los demás scripts de administración): no se publica ni lleva
// login propio. Al arrancar obtiene la identidad AWS (sts:GetCallerIdentity),
// que queda en cada línea de auditoría. Todo sale de DynamoDB (nunca Athena) y
// solo cuando la página lo pide: no hay sondeo en el servidor.
//
// Uso (desde ticket-parsing-cloud/):
//   npm run admin                      # http://localhost:4000
//   ADMIN_PORT=4100 npm run admin
//   AGENTS_TABLE=... TENANTS_TABLE=... TICKETS_TABLE=... USER_POOL_ID=...  # opcional; por defecto los lee del stack
import { createServer } from "node:http";
import { join } from "node:path";

import { createApp } from "./app.js";
import { connectConsole } from "./aws.js";

const PORT = Number(process.env.ADMIN_PORT) || 4000;
const htmlPath = join(__dirname, "index.html");

let started: ReturnType<typeof connectConsole>;
try {
  started = connectConsole();
} catch (err) {
  console.error("No se pudo arrancar la consola:", err instanceof Error ? err.message : err);
  process.exit(1);
}
const { data, operator } = started;
createServer(createApp(data, PORT, htmlPath)).listen(PORT, "127.0.0.1", () => {
  console.log(`Consola de operador en http://localhost:${PORT}  (Ctrl+C para cerrar)`);
  console.log(`Identidad AWS: ${operator.arn}`);
});
