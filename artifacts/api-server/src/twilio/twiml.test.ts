import { describe, expect, it } from "vitest";
import {
  accessCodeStepIndex,
  buildHoldTwiml,
  buildStepTwiml,
  buildResponses,
  isInvalidSpeech,
  parseStep,
  LISTEN,
} from "./twiml";

const BASE = "https://example.com/api/twilio/twiml?t=TOK";
const EXTENSION = "1234";
const ACCESS_CODE = "240200";

function build(over: Partial<Parameters<typeof buildStepTwiml>[0]> = {}): string {
  return buildStepTwiml({
    extension: EXTENSION,
    includeToken: false,
    accessCode: ACCESS_CODE,
    step: 0,
    speechResult: "",
    actionBaseUrl: BASE,
    seed: "seed-fijo",
    ...over,
  });
}

function count(xml: string, re: RegExp): number {
  return (xml.match(re) ?? []).length;
}

describe("buildStepTwiml - paso 0 (llamada recién conectada)", () => {
  // Confirmado en una llamada real: no hace falta esperar a que termine el
  // saludo para marcar el 3 — el colector de tonos del menú principal ya está
  // armado desde que conecta la llamada.
  it("marca el 3 YA, sin escuchar nada antes, y luego escucha el siguiente mensaje", () => {
    const xml = build({ step: 0 });
    expect(xml).toContain('<Play digits="3"');
    expect(xml).toContain("<Gather");
    expect(xml).toContain('input="speech"');
    expect(xml).toContain("step=1");
  });

  it("incluye el respaldo (Redirect con noinput) por si hay silencio tras el 3", () => {
    const xml = build({ step: 0 });
    expect(xml).toContain("<Redirect");
    expect(xml).toContain("noinput");
  });
});

describe("buildStepTwiml - envía la respuesta tras escuchar", () => {

  it("paso 1: marca la extensión con pausa previa y escucha la reacción del IVR", () => {
    const xml = build({ step: 1 });
    expect(xml).toContain(`<Play digits="ww${EXTENSION}"`);
    expect(xml).toContain("<Gather");
    expect(xml).toContain("step=2");
  });

  it("con token: en el paso 2 marca un solo 2 y escucha el siguiente prompt", () => {
    const xml = build({ step: 2, includeToken: true, speechResult: "token" });
    expect(count(xml, /<Play digits="2"/g)).toBe(1);
    expect(xml).toContain("<Gather");
    expect(xml).toContain("step=3");
  });

  it("con token: los pasos 3 y 4 marcan un número al azar de 6 dígitos con pausa previa", () => {
    for (const step of [3, 4]) {
      const xml = build({ step, includeToken: true, speechResult: "token inválido" });
      const m = /<Play digits="ww(\d+)"/.exec(xml);
      expect(m).not.toBeNull();
      expect(m![1]).toMatch(/^\d{6}$/);
      // Aunque el IVR diga "inválido" durante el token, NO debe colgar.
      expect(xml).not.toContain("<Hangup");
      expect(xml).toContain("<Gather");
    }
  });

  it("con token: tras el rechazo (paso 5) captura la clave de acceso con pausa previa sin colgar", () => {
    const xml = build({
      step: 5,
      includeToken: true,
      speechResult: "Lo sentimos, no podemos continuar sin una respuesta válida.",
    });
    expect(xml).toContain(`<Play digits="ww${ACCESS_CODE}"`);
    expect(xml).not.toContain("<Hangup");
    expect(xml).toContain("step=6");
  });
});

describe("buildStepTwiml - colgar si la contestadora dice inválido", () => {
  it("cuelga cuando el SpeechResult dice inválido, sin enviar más tonos", () => {
    const xml = build({
      step: 2,
      includeToken: true,
      speechResult: "Tu número de cuenta es inválido.",
    });
    expect(xml).toContain("<Hangup");
    expect(xml).not.toContain("<Play");
    expect(xml).not.toContain("<Gather");
  });

  it("no cuelga con un mensaje normal del IVR", () => {
    const xml = build({
      step: 2,
      includeToken: true,
      speechResult: "Captura tu clave de acceso.",
    });
    expect(xml).not.toContain("<Hangup");
  });
});

describe("buildStepTwiml - final de la secuencia", () => {
  it("tras la última respuesta manda los dos '1' juntos (sin escucha entre ambos), deja la línea abierta para grabar y cuelga", () => {
    // Sin token: [3, ext, clave, "1,1"] → último índice = 3.
    const xml = build({ step: 3, includeToken: false, speechResult: "ok" });
    expect(count(xml, /<Play digits="1"/g)).toBe(2);
    expect(xml).not.toContain("<Gather");
    expect(xml).toContain(`<Pause length="${LISTEN.gapBetweenDigits}"`);
    expect(xml).toContain(`<Pause length="${LISTEN.finalCapture}"`);
    expect(xml).toContain("<Hangup");
  });

  it("un paso fuera de rango cuelga por seguridad", () => {
    const xml = build({ step: 99, speechResult: "ok" });
    expect(xml).toContain("<Hangup");
    expect(xml).not.toContain("<Play");
  });
});

describe("accessCodeStepIndex - índice del paso de la clave de acceso", () => {
  it("con token, es el paso 5 (tras el baile de token)", () => {
    expect(accessCodeStepIndex(true)).toBe(5);
  });

  it("sin token, es el paso 2 (justo tras la extensión)", () => {
    expect(accessCodeStepIndex(false)).toBe(2);
  });
});

describe("buildHoldTwiml - espera pasiva a un código en vivo", () => {
  it("pausa y redirige a la misma URL sin mandar tonos ni escuchar voz", () => {
    const xml = buildHoldTwiml(`${BASE}&hold=1&hold_step=5`, 5);
    expect(xml).toContain('<Pause length="5"');
    expect(xml).toContain("<Redirect");
    expect(xml).toContain("hold=1");
    expect(xml).toContain("hold_step=5");
    expect(xml).not.toContain("<Play");
    expect(xml).not.toContain("<Gather");
  });
});

describe("buildResponses - orden de las respuestas", () => {
  it("sin token: 3 → número → clave → 1,1 (los dos '1' van juntos, sin escucha entre ambos)", () => {
    expect(buildResponses(EXTENSION, ACCESS_CODE, false, "s")).toEqual([
      ["3"],
      [EXTENSION],
      [ACCESS_CODE],
      ["1", "1"],
    ]);
  });

  it("con token: 3 → número → 2 → azar → azar → clave → 1,1", () => {
    const r = buildResponses(EXTENSION, ACCESS_CODE, true, "seed-fijo");
    expect(r[0]).toEqual(["3"]);
    expect(r[1]).toEqual([EXTENSION]);
    expect(r[2]).toEqual(["2"]);
    // Dos números al azar de 6 dígitos.
    expect(r[3]![0]).toMatch(/^\d{6}$/);
    expect(r[4]![0]).toMatch(/^\d{6}$/);
    expect(r[5]).toEqual([ACCESS_CODE]);
    expect(r[6]).toEqual(["1", "1"]);
  });

  it("los números al azar son deterministas por semilla (estables entre reintentos)", () => {
    const a = buildResponses(EXTENSION, ACCESS_CODE, true, "call-abc");
    const b = buildResponses(EXTENSION, ACCESS_CODE, true, "call-abc");
    // Misma semilla → mismos dígitos (un reintento de Twilio no cambia nada).
    expect(a[3]).toEqual(b[3]);
    expect(a[4]).toEqual(b[4]);
    // Los dos intentos usan índices distintos → dígitos distintos.
    expect(a[3]).not.toEqual(a[4]);
    // Otra llamada (otra semilla) → dígitos distintos.
    const c = buildResponses(EXTENSION, ACCESS_CODE, true, "call-xyz");
    expect(c[3]).not.toEqual(a[3]);
  });
});

describe("buildStepTwiml - speechTimeout numérico override (saldo Banorte)", () => {
  // El saludo de saldo SÍ tiene el menú principal completo (marca 1 al 8), pero
  // es un monólogo largo con pausas cortas entre frases, así que este flujo
  // pisa el speechTimeout con un número de segundos en vez de "auto".
  it("respeta un speechTimeout numérico override en todas las escuchas", () => {
    const stepXml = build({ step: 0, speechTimeout: 2.5 });
    expect(stepXml).toContain('speechTimeout="2.5"');
    const nextXml = build({ step: 1, speechTimeout: 2.5 });
    expect(nextXml).toContain('speechTimeout="2.5"');
  });

  it("paso 0 sigue marcando el 3 del menú aunque haya speechTimeout override", () => {
    const xml = build({ step: 0, speechTimeout: 2.5 });
    expect(xml).toContain('<Play digits="3"');
  });
});

describe("isInvalidSpeech", () => {
  it.each([
    "Tu número de cuenta es inválido.",
    "numero invalido",
    "la cuenta es inválida",
  ])("detecta inválido en %s", (text) => {
    expect(isInvalidSpeech(text)).toBe(true);
  });

  it.each(["Captura tu número de cuenta", "", "Gracias por llamar"])(
    "no marca inválido en %s",
    (text) => {
      expect(isInvalidSpeech(text)).toBe(false);
    },
  );
});

describe("parseStep", () => {
  it("devuelve null cuando falta o es inválido", () => {
    expect(parseStep(undefined)).toBeNull();
    expect(parseStep("")).toBeNull();
    expect(parseStep("-1")).toBeNull();
    expect(parseStep("abc")).toBeNull();
  });

  it("convierte índices válidos", () => {
    expect(parseStep("0")).toBe(0);
    expect(parseStep("3")).toBe(3);
    expect(parseStep(["2"])).toBe(2);
  });
});
