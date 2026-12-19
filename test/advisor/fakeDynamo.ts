import { BatchWriteCommand, DeleteCommand, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

type Item = Record<string, any>;

/**
 * DynamoDB en memoria con lo justo para probar el ciclo de vida de los asuntos: Get, Put,
 * Query (por prefijo o por rango de SK) y Update con condición de igualdad sobre el estado.
 * También lo usa la consola de operador: Query sobre el índice de estado (`gsi1pk` + `gsi1sk >=`),
 * `Select: COUNT`, `Limit`, el filtro por agente de `delete-agent`, Scan, Delete y BatchWrite.
 * No intenta ser un emulador general: si el código usa otra expresión, el fake falla ruidoso.
 * Es UNA tabla: para varias, crear un fake por tabla y enrutar por `TableName`.
 */
export function createFakeDynamo() {
  const items = new Map<string, Item>();
  const id = (pk: string, sk: string) => `${pk}|${sk}`;

  const conditionFailed = () => Object.assign(new Error("The conditional request failed"), { name: "ConditionalCheckFailedException" });

  async function send(command: unknown): Promise<any> {
    if (command instanceof GetCommand) {
      const { pk, sk } = command.input.Key as Item;
      return { Item: structuredClone(items.get(id(pk, sk))) };
    }

    if (command instanceof PutCommand) {
      const item = command.input.Item as Item;
      if (Object.values(item).some((value) => value === undefined)) throw new Error("DynamoDB rechaza valores undefined");
      if ((command.input.ConditionExpression ?? "").includes("attribute_not_exists(pk)") && items.has(id(item.pk, item.sk))) throw conditionFailed();
      items.set(id(item.pk, item.sk), structuredClone(item));
      return {};
    }

    if (command instanceof DeleteCommand) {
      const { pk, sk } = command.input.Key as Item;
      items.delete(id(pk, sk));
      return {};
    }

    if (command instanceof BatchWriteCommand) {
      for (const requests of Object.values(command.input.RequestItems ?? {})) {
        for (const request of requests) {
          if (request.DeleteRequest) items.delete(id(request.DeleteRequest.Key!.pk, request.DeleteRequest.Key!.sk));
          else if (request.PutRequest) items.set(id(request.PutRequest.Item!.pk, request.PutRequest.Item!.sk), structuredClone(request.PutRequest.Item!));
        }
      }
      return {};
    }

    if (command instanceof ScanCommand) {
      return { Items: [...items.values()].map((row) => structuredClone(row)) };
    }

    if (command instanceof QueryCommand) {
      const {
        ExpressionAttributeValues: values = {},
        KeyConditionExpression: condition = "",
        FilterExpression: filter,
        ScanIndexForward = true,
        IndexName,
        Select,
        Limit,
      } = command.input;
      let rows: Item[];
      let sortKey: string;
      if (IndexName === "status-index") {
        sortKey = "gsi1sk";
        rows = [...items.values()].filter((item) => item.gsi1pk === values[":gsi1pk"]);
        if (condition.includes("gsi1sk >= :since")) rows = rows.filter((item) => item.gsi1sk >= values[":since"]);
        else if (condition.trim() !== "gsi1pk = :gsi1pk") throw new Error(`condición de Query no soportada por el fake: ${condition}`);
      } else if (IndexName) {
        throw new Error(`índice no soportado por el fake: ${IndexName}`);
      } else {
        sortKey = "sk";
        rows = [...items.values()].filter((item) => item.pk === values[":pk"]);
        if (condition.includes("begins_with(sk, :prefix)")) rows = rows.filter((item) => item.sk.startsWith(values[":prefix"]));
        else if (condition.includes("sk BETWEEN :since AND :until")) rows = rows.filter((item) => item.sk >= values[":since"] && item.sk <= values[":until"]);
        else if (/sk\s*(>=|<)/.test(condition)) throw new Error("DynamoDB no admite dos condiciones sobre el SK: usar BETWEEN");
        else if (condition.trim() !== "pk = :pk") throw new Error(`condición de Query no soportada por el fake: ${condition}`);
      }
      if (filter === "agentId = :agent") rows = rows.filter((item) => item.agentId === values[":agent"]);
      else if (filter) throw new Error(`FilterExpression no soportada por el fake: ${filter}`);
      rows.sort((a, b) => (a[sortKey] < b[sortKey] ? -1 : 1));
      if (!ScanIndexForward) rows.reverse();
      const limited = Limit !== undefined && rows.length > Limit;
      if (Limit !== undefined) rows = rows.slice(0, Limit);
      const lastKey = limited ? { pk: rows[rows.length - 1]!.pk, sk: rows[rows.length - 1]!.sk } : undefined;
      if (Select === "COUNT") return { Count: rows.length };
      return { Items: rows.map((row) => structuredClone(row)), ...(lastKey ? { LastEvaluatedKey: lastKey } : {}) };
    }

    if (command instanceof UpdateCommand) {
      const { Key, UpdateExpression = "", ConditionExpression = "", ExpressionAttributeNames: names = {}, ExpressionAttributeValues: values = {}, ReturnValues } = command.input;
      const current = items.get(id(Key!.pk, Key!.sk));
      if (ConditionExpression.includes("attribute_exists(pk)") && !current) throw conditionFailed();
      if (ConditionExpression.includes("#status = :expected") && current?.status !== values[":expected"]) throw conditionFailed();
      if (!current) throw new Error("Update sin condición sobre un item inexistente: el fake no lo soporta");

      for (const assignment of UpdateExpression.replace(/^SET /, "").split(", ")) {
        const [left, right] = assignment.split(" = ");
        current[names[left] ?? left] = values[right];
      }
      return ReturnValues === "ALL_NEW" ? { Attributes: structuredClone(current) } : {};
    }

    throw new Error(`comando no soportado por el fake: ${(command as object)?.constructor?.name}`);
  }

  return { send, items, get: (pk: string, sk: string) => items.get(id(pk, sk)) };
}
