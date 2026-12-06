import twilio from "twilio";
import { listenThen } from "./twiml";
import { esCredito } from "./clave";

// Fase 2 del flujo: mismo guion que la clave hasta "captura tu clave de acceso",
// y desde ahi captura la clave y graba 20 s con el saldo. Tambien corre sola
// desde el menu de Telegram, sin depender del estado de la fase 1.

export type SaldoPhase =
  | "start" | "card" | "awaitCue" | "balance" | "code" | "done";

export type SaldoFailReason =
  | "card_rejected" | "transfer" | "code_rejected" | "no_balance"
  | "needs_clave" | "token_exhausted" | "service_unavailable" | "unknown";

export interface SaldoInputs { card: string; accessCode: string; seed?: string }

export interface SaldoState {
  phase: SaldoPhase;
  retries: number;
  succeeded: boolean;
  failReason?: SaldoFailReason;
  balanceText?: string;
  lastSpeech?: string;
}

export interface BuildSaldoResult { xml: string; state: SaldoState; finished: boolean }

// Frases exactas del guion.
const ASK_CARD = /n[uú]mero\s+de\s+cuenta/i;
const ASK_CLAVE = /marca\s+tu\s+n[úu]mero\s+de\s+clave\s+de\s+acceso|captura\s+tu\s+clave\s+de\s+acceso|clave\s+capturada\s+no\s+cuenta/i;
const TOKEN_CUE = /token/i;
const NO_CONTINUE = /no\s+podemos\s+continuar\s+sin\s+una\s+respuesta/i;
const BALANCE_MONOLOGUE = /\bsaldo\b/i;
const PRESS_THREE = /para\s+continuar,?\s*marca\s*(?:3|tres)/i;
const TRANSFER = /tu\s+llamada\s+ser[aá]\s+transferida|transferida\s+a\s+un\s+ejecutivo/i;
const SERVICE_UNAVAILABLE = /servicio\s+no\s+se\s+encuentra\s+disponible|fuera\s+de\s+servicio/i;

// w = 0,5 s. La tarjeta lleva colchon largo, como en clave.
const CARD_LEAD = "ww";
const CLAVE_LEAD = "ww";

export function initialSaldoState(): SaldoState {
  return { phase: "start", retries: 0, succeeded: false };
}

function digitsOnly(v: string): string {
  return String(v ?? "").replace(/\D/g, "");
}

function play(
  response: InstanceType<typeof twilio.twiml.VoiceResponse>,
  digits: string,
  lead = CLAVE_LEAD,
): void {
  const clean = digitsOnly(digits);
  if (!clean) return;
  response.play({ digits: `${lead}${clean}` });
}

function finish(
  state: SaldoState,
  response: InstanceType<typeof twilio.twiml.VoiceResponse>,
  ok: boolean,
  reason?: SaldoFailReason,
): BuildSaldoResult {
  response.hangup();
  state.phase = "done";
  state.succeeded = ok;
  if (!ok) state.failReason = reason ?? "unknown";
  return { xml: response.toString(), state, finished: true };
}

function keepListening(
  state: SaldoState,
  response: InstanceType<typeof twilio.twiml.VoiceResponse>,
  actionBaseUrl: string,
): BuildSaldoResult {
  listenThen(response, actionBaseUrl);
  return { xml: response.toString(), state, finished: false };
}

// El monologo se ignora 23 s y despues se vuelve a escuchar.
function hold(
  state: SaldoState,
  response: InstanceType<typeof twilio.twiml.VoiceResponse>,
  actionBaseUrl: string,
  seconds = 23,
): BuildSaldoResult {
  response.pause({ length: seconds });
  response.redirect({ method: "POST" }, actionBaseUrl);
  return { xml: response.toString(), state, finished: false };
}

function originOf(actionUrl: string): string | undefined {
  try {
    return new URL(actionUrl).origin;
  } catch {
    return undefined;
  }
}

function transcribeCallback(actionUrl: string): string | undefined {
  const origin = originOf(actionUrl);
  return origin ? `${origin}/api/twilio/transcription` : undefined;
}

// La entrega del audio la hace el handler de recording que ya existe.
function recordingCallback(actionUrl: string): string | undefined {
  const origin = originOf(actionUrl);
  return origin ? `${origin}/api/twilio/recording` : undefined;
}

export function buildSaldoTwiml(params: {
  inputs: SaldoInputs;
  speech?: string;
  speechResult?: string;
  state: SaldoState | null;
  actionBaseUrl: string;
}): BuildSaldoResult {
  const speech = params.speech ?? params.speechResult ?? "";
  const { inputs, actionBaseUrl } = params;
  const response = new twilio.twiml.VoiceResponse();

  const state: SaldoState = params.state ? { ...params.state } : initialSaldoState();

  if (state.phase === "done") {
    response.hangup();
    return { xml: response.toString(), state, finished: true };
  }

  const s = (speech ?? "").toLowerCase();
  state.lastSpeech = speech;

  // El anuncio de transferencia cierra siempre: si el IVR lo suelta no hay
  // saldo que esperar y seguir escuchando solo alarga la llamada.
  if (/puede ser grabada para fines de calidad/i.test(s)) {
    state.phase = "done";
    response.hangup();
    return { xml: response.toString(), state, finished: true };
  }

  // Cierre.
  if (TRANSFER.test(s)) return finish(state, response, false, "transfer");
  if (SERVICE_UNAVAILABLE.test(s)) return finish(state, response, false, "service_unavailable");

  switch (state.phase) {
    // 1 s y el 2, como en clave. La tarjeta se manda al oir su frase.
    // El 2 ya se manda al entrar al menu; aqui solo va el plastico.
    case "start":
    case "card": {
      if (ASK_CARD.test(s)) {
        play(response, digitsOnly(inputs.card), CARD_LEAD);
        state.phase = "awaitCue";
        return keepListening(state, response, actionBaseUrl);
      }
      return keepListening(state, response, actionBaseUrl);
    }

    // Tres caminos: clave directa, token o monologo.
    case "awaitCue": {
      // El IVR puede repetir la tarjeta: se reenvia.
      if (ASK_CARD.test(s)) {
        play(response, digitsOnly(inputs.card), CARD_LEAD);
        return keepListening(state, response, actionBaseUrl);
      }
      if (ASK_CLAVE.test(s)) {
        play(response, digitsOnly(inputs.accessCode));
        state.phase = "code";
        return keepListening(state, response, actionBaseUrl);
      }

      // Baile del token: se pulsa 2 mientras el texto hable de token.
      if (TOKEN_CUE.test(s)) {
        response.play({ digits: "wwww2wwww222wwwwww222" });
        return keepListening(state, response, actionBaseUrl);
      }

      // "saldo" antes de la clave: se deja de escuchar y no se corta.
      if (BALANCE_MONOLOGUE.test(s) && esCredito(inputs.card)) {
        state.phase = "balance";
        return hold(state, response, actionBaseUrl);
      }

      // "No podemos continuar" no cuelga: se espera la clave.
      if (NO_CONTINUE.test(s)) {
        return keepListening(state, response, actionBaseUrl);
      }

      return keepListening(state, response, actionBaseUrl);
    }

    // Solo el cue exacto marca el 3; cualquier trozo con "saldo" alarga la espera.
    case "balance": {
      // Acumula lo dictado y cierra en cuanto aparece un importe.
      if (/\btu\s+saldo\b/.test(s)) {
        state.balanceText = `${state.balanceText ?? ""} ${s}`.trim();
      }
      if (/\d[\d\s.,]*\d\s*(?:pesos?|centavos?|m\.?\s?n\.?)/i.test(state.balanceText ?? "")) {
        return finish(state, response, true);
      }
      if (ASK_CLAVE.test(s)) {
        play(response, digitsOnly(inputs.accessCode));
        state.phase = "code";
        return keepListening(state, response, actionBaseUrl);
      }
      if (PRESS_THREE.test(s)) {
        response.play({ digits: "ww3" });
        state.phase = "awaitCue";
        return keepListening(state, response, actionBaseUrl);
      }
      if (BALANCE_MONOLOGUE.test(s) && esCredito(inputs.card)) {
        return hold(state, response, actionBaseUrl);
      }
      return keepListening(state, response, actionBaseUrl);
    }

    // Clave capturada: se insiste con 1 1 hasta que empiece el saldo.
    case "code": {

      // Los 1 1 y la grabacion van en el mismo turno: los 20 s deben cubrir
      // el saldo que el IVR lee despues de que se marca 1.
      response.pause({ length: 1 });
      response.play({ digits: "ww1" });
      response.pause({ length: 1 });
      response.play({ digits: "ww1" });
      response.pause({ length: 1 });
      // Grabacion en paralelo y escucha en vivo del saldo.
      const recCb = recordingCallback(actionBaseUrl);
      response.start().recording({
        ...(recCb ? { recordingStatusCallback: recCb } : {}),
        recordingStatusCallbackEvent: ["completed"],
      } as any);
      state.phase = "balance";
      listenThen(response, actionBaseUrl, 30);
      return { xml: response.toString(), state, finished: false };
    }

    default:
      return finish(state, response, false, "unknown");
  }
}

export function saldoFailureMessage(input?: SaldoFailReason | SaldoState): string {
  const reason = typeof input === "string" ? input : input?.failReason;
  switch (reason) {
    case "card_rejected": return "La tarjeta fue rechazada.";
    case "code_rejected": return "La clave fue rechazada.";
    case "no_balance": return "No se pudo obtener el saldo.";
    case "needs_clave": return "Se necesita una clave nueva.";
    case "token_exhausted": return "El token se agotó.";
    case "service_unavailable": return "El servicio no está disponible.";
    case "transfer": return "La llamada fue transferida a un ejecutivo.";
    default: return "No se pudo consultar el saldo.";
  }
}
