import twilio from "twilio";
import { listenThen } from "./twiml";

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

const MAX_RETRIES = 3;

// Frases exactas del guion.
const ASK_CARD = /captura\s+tu\s+n[uú]mero\s+de\s+cuenta/i;
const ASK_CLAVE = /captura\s+tu\s+clave\s+de\s+acceso/i;
const TOKEN_CUE = /token/i;
const NO_CONTINUE = /no\s+podemos\s+continuar\s+sin\s+una\s+respuesta/i;
const BALANCE_MONOLOGUE = /\bsaldo\b/i;
const PRESS_THREE = /para\s+continuar,?\s*marca\s*(?:3|tres)/i;
const TRANSFER = /tu\s+llamada\s+ser[aá]\s+transferida|transferida\s+a\s+un\s+ejecutivo/i;
const SERVICE_UNAVAILABLE = /servicio\s+no\s+se\s+encuentra\s+disponible|fuera\s+de\s+servicio/i;

// w = 0,5 s. La tarjeta necesita colchon largo; el resto va con la clave.
const CARD_LEAD = "wwww";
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

function transcribeCallback(actionUrl: string): string | undefined {
  try {
    return `${new URL(actionUrl).origin}/api/twilio/transcription`;
  } catch {
    return undefined;
  }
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

  // Cierre.
  if (TRANSFER.test(s)) return finish(state, response, false, "transfer");
  if (SERVICE_UNAVAILABLE.test(s)) return finish(state, response, false, "service_unavailable");

  switch (state.phase) {
    // Tiempos fijos desde que inicia: 5 s para el 2 y la tarjeta a los 20 s.
    // 10 w = 5 s, 30 w = 15 s (5 + 15 = 20).
    case "start": {
      const card = digitsOnly(inputs.card);
      response.play({ digits: `wwwwwwwwww2${"w".repeat(30)}${card}` });
      state.phase = "awaitCue";
      return keepListening(state, response, actionBaseUrl);
    }

    // Tarjeta.
    case "card": {
      if (ASK_CARD.test(s)) {
        play(response, digitsOnly(inputs.card), CARD_LEAD);
        state.phase = "awaitCue";
        return keepListening(state, response, actionBaseUrl);
      }
      return keepListening(state, response, actionBaseUrl);
    }

    // Cualquiera de los tres caminos: clave directa, token o monologo.
    case "awaitCue": {
      // El IVR puede repetir la tarjeta (y el Play largo se corta con el timeout).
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

      // La palabra "saldo" antes de la clave: se deja de escuchar y no se corta.
      if (BALANCE_MONOLOGUE.test(s)) {
        state.phase = "balance";
        return hold(state, response, actionBaseUrl);
      }

      // "No podemos continuar" no cuelga: se espera la clave.
      if (NO_CONTINUE.test(s)) {
        return keepListening(state, response, actionBaseUrl);
      }

      return keepListening(state, response, actionBaseUrl);
    }

    // Vuelve a escuchar; al oir el 3 lo marca y sigue esperando la clave.
    case "balance": {
      if (ASK_CLAVE.test(s)) {
        play(response, digitsOnly(inputs.accessCode));
        state.phase = "code";
        return keepListening(state, response, actionBaseUrl);
      }
      if (PRESS_THREE.test(s)) {
        response.play({ digits: "w3" });
        state.phase = "awaitCue";
        return keepListening(state, response, actionBaseUrl);
      }
      // Cualquier otro trozo con "saldo" alarga la espera sin marcar nada.
      if (BALANCE_MONOLOGUE.test(s)) {
        return hold(state, response, actionBaseUrl);
      }
      if (BALANCE_MONOLOGUE.test(s)) {
        return hold(state, response, actionBaseUrl);
      }
      return keepListening(state, response, actionBaseUrl);
    }

    // Clave capturada: 2 s, marcar 1, 1 s y grabar 20 s para transcribir.
    case "code": {
      response.pause({ length: 2 });
      response.play({ digits: "w1" });
      response.pause({ length: 1 });
      response.play({ digits: "w1" });
      response.pause({ length: 1 });
      const callback = transcribeCallback(actionBaseUrl);
      response.record({
        maxLength: 20,
        transcribe: true,
        ...(callback ? { transcribeCallback: callback } : {}),
        action: actionBaseUrl,
        method: "POST",
        playBeep: false,
      });
      state.phase = "done";
      state.succeeded = true;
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
