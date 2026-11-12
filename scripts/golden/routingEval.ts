/**
 * Evaluador del set dorado de rutas del asistente: dada la lista de herramientas que el
 * modelo pidió en su PRIMER turno, decide si coincide con lo esperado. Lógica pura, sin red:
 * la prueba de Jest la cubre y el runner (scripts/golden-routing.ts) la usa contra Bedrock.
 */

/** Cómo comparar un valor del input de la herramienta. */
export type ArgMatcher =
  | string
  | number
  | boolean
  | { oneOf: Array<string | number | boolean> }
  | { regex: string; flags?: string }
  | { absent: true }
  | { present: true }
  | { [key: string]: ArgMatcher };

export interface CallSpec {
  tool: string;
  /** Subconjunto del input: solo se comparan las claves nombradas. */
  input?: Record<string, ArgMatcher>;
}

export interface RoutingCase {
  id: number;
  question: string;
  /** Al menos una llamada del primer turno debe coincidir con alguna de estas. */
  accept: CallSpec[];
  /** Responder sin herramienta es válido (p. ej. rechazar una pregunta fuera de alcance). */
  acceptNoTool?: boolean;
  /** Ninguna llamada del primer turno puede coincidir con estas. */
  forbid?: CallSpec[];
  /** Hallazgo de la auditoría que hoy hace fallar este caso (xfail): se reporta, no rompe la corrida. */
  knownGap?: string;
  /** Aclaración humana de por qué se espera esto. */
  note?: string;
}

export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function matchValue(matcher: ArgMatcher, actual: unknown): boolean {
  if (typeof matcher === "string" || typeof matcher === "number" || typeof matcher === "boolean") {
    return actual === matcher;
  }
  if ("absent" in matcher && matcher.absent === true) return actual === undefined || actual === null;
  if ("present" in matcher && matcher.present === true) return actual !== undefined && actual !== null;
  if ("oneOf" in matcher && Array.isArray(matcher.oneOf)) return matcher.oneOf.some((option) => option === actual);
  if ("regex" in matcher && typeof matcher.regex === "string") {
    return typeof actual === "string" && new RegExp(matcher.regex, typeof matcher.flags === "string" ? matcher.flags : "").test(actual);
  }
  // Objeto anidado (p. ej. filters): cada clave nombrada debe coincidir.
  if (!isPlainObject(actual)) return false;
  return Object.entries(matcher).every(([key, sub]) => matchValue(sub as ArgMatcher, actual[key]));
}

export function callMatches(spec: CallSpec, call: ToolCall): boolean {
  if (spec.tool !== call.name) return false;
  if (!spec.input) return true;
  return Object.entries(spec.input).every(([key, matcher]) => matchValue(matcher, call.input[key]));
}

export interface Verdict {
  pass: boolean;
  reason: string;
}

export function evaluateCase(testCase: RoutingCase, calls: ToolCall[]): Verdict {
  for (const spec of testCase.forbid ?? []) {
    const hit = calls.find((call) => callMatches(spec, call));
    if (hit) return { pass: false, reason: `llamada prohibida: ${JSON.stringify(hit)}` };
  }
  if (calls.length === 0) {
    return testCase.acceptNoTool ? { pass: true, reason: "sin herramienta (permitido)" } : { pass: false, reason: "no llamó ninguna herramienta" };
  }
  const ok = calls.some((call) => testCase.accept.some((spec) => callMatches(spec, call)));
  return ok ? { pass: true, reason: "ok" } : { pass: false, reason: `ninguna llamada coincide: ${JSON.stringify(calls)}` };
}

export type CaseOutcome = "pass" | "fail" | "xfail" | "xpass";

/** Un caso pasa si al menos `threshold` de sus corridas pasan (el modelo no es determinista). */
export function classify(testCase: RoutingCase, passes: number, runs: number, threshold: number): CaseOutcome {
  const passed = runs > 0 && passes / runs >= threshold;
  if (testCase.knownGap) return passed ? "xpass" : "xfail";
  return passed ? "pass" : "fail";
}
