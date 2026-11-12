/*
 * Set dorado de rutas del asistente: manda cada pregunta a Bedrock con el MISMO prompt y las
 * MISMAS herramientas que producción (fecha fija: jueves 2026-11-12, Bogotá) y comprueba qué
 * herramienta y qué parámetros elige en su primer turno. No ejecuta ninguna herramienta ni
 * toca Athena/DynamoDB: solo cuesta llamadas a Bedrock (una por pregunta y corrida).
 *
 * Requiere credenciales AWS con acceso a Bedrock (us-east-1).
 *
 * Uso:
 *   npm run golden-routing                      # las 40 preguntas, 3 corridas cada una
 *   npm run golden-routing -- --only 8,14       # solo esos ids
 *   npm run golden-routing -- --runs 5 --threshold 0.8
 *   npm run golden-routing -- --verbose         # imprime las llamadas de cada corrida
 *
 * Códigos de salida: 0 si ningún caso sin `knownGap` falla; 1 si alguno falla.
 */
import { BedrockRuntimeClient, ConverseCommand, type Message } from "@aws-sdk/client-bedrock-runtime";

import { buildSystemPrompt, buildTools } from "../src/assistant/askHandler.js";
import { classify, evaluateCase, type CaseOutcome, type ToolCall } from "./golden/routingEval.js";
import { GOLDEN_NOW, GOLDEN_TIME_ZONE, ROUTING_CASES } from "./golden/routingCases.js";

const MODEL_ID = process.env.BEDROCK_MODEL_ID ?? "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const CONCURRENCY = 4;

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
const RUNS = Number(arg("runs") ?? 3);
const THRESHOLD = Number(arg("threshold") ?? 0.6);
const VERBOSE = process.argv.includes("--verbose");
const ONLY = arg("only")?.split(",").map(Number);

const bedrock = new BedrockRuntimeClient({ region: "us-east-1" });

// Ficha del negocio de prueba: la misma forma que arma loadAskBusinessContext.
const systemPrompt = buildSystemPrompt(GOLDEN_NOW, GOLDEN_TIME_ZONE, "business", {
  businessName: "Panadería Demo",
  timeZone: GOLDEN_TIME_ZONE,
  branchLabels: ["Sol", "Chapinero", "Centro"],
  profile: { currency: "COP", locale: "es-CO", industry: "panadería" },
});
const tools = buildTools();

async function firstTurnCalls(question: string): Promise<ToolCall[]> {
  const messages: Message[] = [{ role: "user", content: [{ text: question }] }];
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await bedrock.send(
        new ConverseCommand({
          modelId: MODEL_ID,
          system: [{ text: systemPrompt }],
          messages,
          toolConfig: { tools },
          inferenceConfig: { maxTokens: 1024, temperature: 0.3 },
        }),
      );
      return (response.output?.message?.content ?? [])
        .filter((block) => block.toolUse)
        .map((block) => ({ name: block.toolUse!.name ?? "", input: (block.toolUse!.input ?? {}) as Record<string, unknown> }));
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
    }
  }
}

interface CaseResult {
  id: number;
  question: string;
  outcome: CaseOutcome;
  passes: number;
  failures: string[];
  knownGap?: string;
}

async function runCase(testCase: (typeof ROUTING_CASES)[number]): Promise<CaseResult> {
  let passes = 0;
  const failures: string[] = [];
  for (let run = 0; run < RUNS; run++) {
    const calls = await firstTurnCalls(testCase.question);
    const verdict = evaluateCase(testCase, calls);
    if (VERBOSE) console.log(`  #${testCase.id} corrida ${run + 1}: ${verdict.pass ? "ok" : "FALLA"} ${JSON.stringify(calls)}`);
    if (verdict.pass) passes++;
    else failures.push(verdict.reason);
  }
  return { id: testCase.id, question: testCase.question, outcome: classify(testCase, passes, RUNS, THRESHOLD), passes, failures, knownGap: testCase.knownGap };
}

async function main(): Promise<void> {
  const cases = ROUTING_CASES.filter((testCase) => !ONLY || ONLY.includes(testCase.id));
  console.log(`modelo ${MODEL_ID} · ${cases.length} casos · ${RUNS} corridas · umbral ${THRESHOLD}\n`);

  const results: CaseResult[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < cases.length) {
        const testCase = cases[next++];
        results.push(await runCase(testCase));
      }
    }),
  );
  results.sort((a, b) => a.id - b.id);

  const label: Record<CaseOutcome, string> = { pass: "PASA ", fail: "FALLA", xfail: "xfail", xpass: "XPASS" };
  for (const result of results) {
    console.log(`${label[result.outcome]} #${String(result.id).padStart(2)} (${result.passes}/${RUNS}) ${result.question}`);
    if (result.outcome === "fail" || result.outcome === "xfail") {
      console.log(`        ${result.failures[0]}`);
      if (result.knownGap) console.log(`        conocido: ${result.knownGap}`);
    }
    if (result.outcome === "xpass") console.log(`        ya pasa: quitar knownGap (${result.knownGap})`);
  }

  const count = (outcome: CaseOutcome) => results.filter((result) => result.outcome === outcome).length;
  console.log(`\npasan ${count("pass")} · fallan ${count("fail")} · xfail ${count("xfail")} · xpass ${count("xpass")}`);
  process.exit(count("fail") > 0 ? 1 : 0);
}

void main();
