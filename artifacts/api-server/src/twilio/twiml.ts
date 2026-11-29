import { createHash } from "node:crypto";
import twilio from "twilio";

export const LISTEN = {
  language: "es-MX",
  speechTimeout: "auto" as const,
  timeout: 20,
} as const;

export const MAX_RETRIES_PER_DATA = 3;
export const RANDOM_TOKEN_LENGTH = 6;

export function seededDigits(seed: string, index: number, n: number): string {
  const hash = createHash("sha256").update(`${seed}:${index}`).digest();
  let out = "";
  for (let i = 0; i < n; i++) out += (hash[i % hash.length]! % 10).toString();
  return out;
}

export function isInvalidSpeech(speechResult: string): boolean {
  return /inv[aá]lid/i.test(speechResult ?? "");
}

export function isUnreceivedSpeech(speechResult: string): boolean {
  return /no\s+(?:fue\s+)?recibid|no\s+se\s+recibi[oó]/i.test(speechResult ?? "");
}

export function isGreetingFragment(speechResult: string): boolean {
  return /^\s*(?:buenos?\s+|buenas\s+)?(?:d[ií]as?|tardes?|noches?)\.?\s*$/i.test(speechResult ?? "");
}

export function isTokenCycleEnd(speechResult: string): boolean {
  return /vencimiento|fecha\s+de\s+vencimiento|mes\s+y\s+a[ñn]o/i.test(speechResult ?? "");
}

export function listenThen(
  response: InstanceType<typeof twilio.twiml.VoiceResponse>,
  actionUrl: string,
  speechTimeout: number | "auto" = LISTEN.speechTimeout,
): void {
  const sep = actionUrl.includes("?") ? "&" : "?";
  response.gather({
    input: ["speech"],
    speechModel: "phone_call",
    enhanced: true,
    hints: "NIP, token, vencimiento, clave de acceso, ejecutivo, menú anterior, asterisco",
    speechTimeout: String(speechTimeout),
    timeout: LISTEN.timeout,
    language: LISTEN.language,
    action: actionUrl,
    method: "POST",
  });
  // El redirect solo corre si el gather no recibe nada.
  response.redirect({ method: "POST" }, `${actionUrl}${sep}noinput=1`);
}

export function buildRelistenTwiml(actionUrl: string): string {
  const response = new twilio.twiml.VoiceResponse();
  listenThen(response, actionUrl);
  return response.toString();
}

export function buildHoldTwiml(actionUrl: string, pauseSeconds = 2): string {
  const response = new twilio.twiml.VoiceResponse();
  response.pause({ length: pauseSeconds });
  response.redirect({ method: "POST" }, actionUrl);
  return response.toString();
}

export function parseStep(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export function parseRetries(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return 0;
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  return Number.isInteger(n) && n >= 0 && n < MAX_RETRIES_PER_DATA ? n : 0;
}
