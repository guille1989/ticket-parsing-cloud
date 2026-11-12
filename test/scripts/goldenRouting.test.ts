import { buildSystemPrompt, buildTools } from "../../src/assistant/askHandler";
import { IMPLEMENTED_INTENTS } from "../../src/analytics/engine/types";
import { GOLDEN_NOW, GOLDEN_TIME_ZONE, ROUTING_CASES } from "../../scripts/golden/routingCases";
import { callMatches, classify, evaluateCase, matchValue, type CallSpec } from "../../scripts/golden/routingEval";

const toolNames = buildTools().map((tool) => tool.toolSpec?.name);
const allSpecs = (): CallSpec[] => ROUTING_CASES.flatMap((testCase) => [...testCase.accept, ...(testCase.forbid ?? [])]);

describe("set dorado de rutas: integridad de los casos", () => {
  test("son 40 preguntas con ids únicos y consecutivos", () => {
    expect(ROUTING_CASES).toHaveLength(40);
    expect(ROUTING_CASES.map((testCase) => testCase.id)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(new Set(ROUTING_CASES.map((testCase) => testCase.question)).size).toBe(40);
  });

  test("todo caso acepta alguna llamada o permite responder sin herramienta", () => {
    for (const testCase of ROUTING_CASES) expect(testCase.accept.length > 0 || testCase.acceptNoTool).toBeTruthy();
  });

  test("las herramientas que nombran los casos existen en buildTools", () => {
    for (const spec of allSpecs()) expect(toolNames).toContain(spec.tool);
  });

  test("los intents que nombran los casos son intents implementados", () => {
    for (const spec of allSpecs().filter((s) => s.tool === "analyze_business")) {
      const intent = spec.input?.intent;
      if (typeof intent === "string") expect(IMPLEMENTED_INTENTS as readonly string[]).toContain(intent);
    }
  });

  test("el prompt de la corrida dorada lleva la fecha fija (jueves 2026-11-12 en Bogotá)", () => {
    const prompt = buildSystemPrompt(GOLDEN_NOW, GOLDEN_TIME_ZONE, "business", { timeZone: GOLDEN_TIME_ZONE, branchLabels: [] });
    expect(prompt).toContain("Hoy es 2026-11-12");
    expect(new Date("2026-11-12T12:00:00Z").getUTCDay()).toBe(4);
  });
});

describe("evaluador", () => {
  test("matchValue: igualdad, oneOf, regex, absent y present", () => {
    expect(matchValue("a", "a")).toBe(true);
    expect(matchValue({ oneOf: ["x", "y"] }, "y")).toBe(true);
    expect(matchValue({ regex: "sol", flags: "i" }, "Sol Norte")).toBe(true);
    expect(matchValue({ regex: "sol" }, 5)).toBe(false);
    expect(matchValue({ absent: true }, undefined)).toBe(true);
    expect(matchValue({ present: true }, undefined)).toBe(false);
  });

  test("callMatches compara un subconjunto del input, también anidado", () => {
    const call = { name: "run_widget_query", input: { field: "total", filters: { dateFrom: "2026-11-11", dateTo: "2026-11-11", branch: "Sol" } } };
    expect(callMatches({ tool: "run_widget_query", input: { filters: { dateFrom: "2026-11-11" } } }, call)).toBe(true);
    expect(callMatches({ tool: "run_widget_query", input: { filters: { dateFrom: "2026-11-10" } } }, call)).toBe(false);
    expect(callMatches({ tool: "list_tickets" }, call)).toBe(false);
  });

  test("el caso 8: weekly_sales_decline para 'por qué ayer' es la ruta equivocada (la clase del bug de ayer)", () => {
    const testCase = ROUTING_CASES.find((c) => c.id === 8)!;
    expect(evaluateCase(testCase, [{ name: "analyze_business", input: { intent: "weekly_sales_decline", day: "yesterday" } }]).pass).toBe(false);
    expect(evaluateCase(testCase, [{ name: "analyze_business", input: { intent: "business_status_today", day: "yesterday" } }]).pass).toBe(true);
  });

  test("sin herramienta solo pasa si el caso lo permite", () => {
    expect(evaluateCase(ROUTING_CASES.find((c) => c.id === 31)!, []).pass).toBe(true);
    expect(evaluateCase(ROUTING_CASES.find((c) => c.id === 2)!, []).pass).toBe(false);
  });

  test("una llamada prohibida falla aunque otra llamada del mismo turno sea la correcta", () => {
    const testCase = ROUTING_CASES.find((c) => c.id === 28)!;
    const good = { name: "run_widget_query", input: { groupBy: "paymentMethod" } };
    const bad = { name: "run_widget_query", input: { field: "total", filters: { descriptionContains: "efectivo" } } };
    expect(evaluateCase(testCase, [good]).pass).toBe(true);
    expect(evaluateCase(testCase, [good, bad]).pass).toBe(false);
  });

  test("classify: umbral de corridas y xfail/xpass para casos con knownGap", () => {
    const plain = { id: 1, question: "q", accept: [] };
    const gap = { ...plain, knownGap: "hallazgo" };
    expect(classify(plain, 2, 3, 0.6)).toBe("pass");
    expect(classify(plain, 1, 3, 0.6)).toBe("fail");
    expect(classify(gap, 0, 3, 0.6)).toBe("xfail");
    expect(classify(gap, 3, 3, 0.6)).toBe("xpass");
  });
});
