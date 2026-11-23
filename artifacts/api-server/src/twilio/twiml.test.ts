import { describe, expect, it } from "vitest";
import twilio from "twilio";
import {
  LISTEN,
  isGreetingFragment,
  isInvalidSpeech,
  listenThen,
  seededDigits,
} from "./twiml";

const ACTION = "https://example.com/api/twilio/twiml?t=tok";

function build(speechTimeout?: number | "auto"): string {
  const response = new twilio.twiml.VoiceResponse();
  if (speechTimeout === undefined) listenThen(response, ACTION);
  else listenThen(response, ACTION, speechTimeout);
  return response.toString();
}

describe("seededDigits", () => {
  it("es determinista para la misma semilla e índice", () => {
    expect(seededDigits("tok", 3, 6)).toBe(seededDigits("tok", 3, 6));
  });

  it("cambia con el índice y con la semilla", () => {
    expect(seededDigits("tok", 3, 6)).not.toBe(seededDigits("tok", 4, 6));
    expect(seededDigits("tok", 3, 6)).not.toBe(seededDigits("otro", 3, 6));
  });

  it("devuelve solo dígitos y la longitud pedida", () => {
    expect(seededDigits("tok", 3, 6)).toMatch(/^\d{6}$/);
    expect(seededDigits("tok", 3, 1)).toMatch(/^\d$/);
  });
});

describe("isInvalidSpeech", () => {
  it("detecta la frase con y sin acento", () => {
    expect(isInvalidSpeech("El dato ingresado es inválido")).toBe(true);
    expect(isInvalidSpeech("numero invalido")).toBe(true);
  });

  it("no matchea 'válido' solo", () => {
    expect(isInvalidSpeech("El número es válido")).toBe(false);
    expect(isInvalidSpeech("")).toBe(false);
  });
});

describe("isGreetingFragment", () => {
  it("detecta saludos y fragmentos de saludo", () => {
    expect(isGreetingFragment("Buenos días.")).toBe(true);
    expect(isGreetingFragment("Buenas noches")).toBe(true);
    expect(isGreetingFragment("tarde")).toBe(true);
    expect(isGreetingFragment("  noche  ")).toBe(true);
  });

  it("no matchea cuando ya hay contenido del menú", () => {
    expect(isGreetingFragment("Buenos días, marque una opción")).toBe(false);
    expect(isGreetingFragment("Captura tu número de cuenta")).toBe(false);
    expect(isGreetingFragment("")).toBe(false);
  });
});

describe("listenThen", () => {
  it("arma un Gather de voz con el idioma y el timeout configurados", () => {
    const xml = build();
    expect(xml).toContain("<Gather");
    expect(xml).toContain('input="speech"');
    expect(xml).toContain(`language="${LISTEN.language}"`);
    expect(xml).toContain(`timeout="${LISTEN.timeout}"`);
    expect(xml).toContain('speechTimeout="auto"');
    expect(xml).toContain(ACTION);
  });

  it("acepta un speechTimeout numérico", () => {
    expect(build(2.5)).toContain('speechTimeout="2.5"');
  });

  it("agrega el Redirect de noinput por si hay silencio", () => {
    const xml = build();
    expect(xml).toContain("<Redirect");
    expect(xml).toContain(`${ACTION}&amp;noinput=1`);
  });
});