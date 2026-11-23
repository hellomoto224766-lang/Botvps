import { createHash } from "node:crypto";
import twilio from "twilio";

export const LISTEN = {
  language: "es-MX",
  speechTimeout: "auto" as const,
  /** Silencio máximo antes de disparar el callback igual. */
  timeout: 20,
} as const;

/** Cantidad de dígitos del número al azar que se marca como "token" falso. */
export const RANDOM_TOKEN_LENGTH = 6;

/**
 * Número de `n` dígitos determinista por semilla e índice. La semilla es el
 * token del callback: si Twilio reintenta, el paso emite los mismos dígitos.
 */
export function seededDigits(seed: string, index: number, n: number): string {
  const hash = createHash("sha256").update(`${seed}:${index}`).digest();
  let s = "";
  for (let i = 0; i < n; i++) s += (hash[i % hash.length]! % 10).toString();
  return s;
}

/** ¿La contestadora dijo que el dato es inválido? (con o sin acento). */
export function isInvalidSpeech(speechResult: string): boolean {
  return /inv[aá]lid/i.test(speechResult ?? "");
}

/**
 * ¿El `SpeechResult` es SOLO el saludo ("Buenas noches.")? El reconocimiento a
 * veces corta justo tras el saludo; si eso se confunde con "el IVR terminó" y se
 * manda la tarjeta, los tonos llegan antes de que el colector esté armado.
 */
export function isGreetingFragment(speechResult: string): boolean {
  return /^\s*(?:buenos?\s+|buenas\s+)?(?:d[ií]as?|tardes?|noches?)\.?\s*$/i.test(
    speechResult ?? "",
  );
}

/** Escucha (Gather de voz) + respaldo (Redirect) por si hay silencio. */
export function listenThen(
  response: InstanceType<typeof twilio.twiml.VoiceResponse>,
  actionUrl: string,
  speechTimeout: number | "auto" = LISTEN.speechTimeout,
): void {
  response.gather({
    input: ["speech"],
    speechTimeout: String(speechTimeout),
    timeout: LISTEN.timeout,
    language: LISTEN.language,
    action: actionUrl,
    method: "POST",
  });
  response.redirect({ method: "POST" }, `${actionUrl}&noinput=1`);
}