import twilio from "twilio";
import { isInvalidSpeech, isUnreceivedSpeech, listenThen } from "./twiml";

export type SaldoPhase =
  | "menu" | "card" | "afterCard" | "awaitCue" | "balance" | "confirm" | "done";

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

const CARD_PROMPT = /(?:ingresa|digita|captura|marca)\s+(?:el\s+)?n[úu]mero\s+(?:de\s+)?tu\s+tarjeta/i;
const ACCESS_PROMPT = /(?:ingresa|digita|captura|marca)\s+(?:tu\s+)?clave\s+(?:de\s+)?acceso/i;
const BALANCE_CUE = /tu\s+saldo|saldo\s+disponible|saldo\s+en\s+cuenta|monto\s+de\s+tu\s+saldo/i;
const CARD_REJECTED = /tarjeta\s+(?:no\s+corresponde|inv[aá]lida|rechazada|no\s+se\s+reconoce)|n[úu]mero\s+de\s+cuenta\s+es\s+inv[aá]lido/i;
const CODE_REJECTED = /clave\s+(?:inv[aá]lida|incorrecta|no\s+coincide|rechazada)|c[oó]digo\s+err[oó]neo/i;
const TRANSFER = /llamada\s+ser[aá]\s+transferida|transferida\s+a\s+un\s+ejecutivo/i;
const TRANSFER_NEG = /\b(?:para|con|a)\s+un\s+(?:asesor|ejecutivo|operadora)\s+mar(?:ca|que)\b/i;
const NO_BALANCE = /no\s+cuentas\s+con\s+saldo|saldo\s+cero|sin\s+saldo\s+disponible/i;
const SERVICE_UNAVAILABLE = /servicio\s+no\s+disponible|fuera\s+de\s+servicio|por\s+el\s+momento\s+no\s+podemos/i;
const MENU_CUE = /consulta\s+de\s+saldo|saldo\s+y\s+movimientos/i;
const END_PROMPT = /gracias\s+por\s+llamar|que\s+tengas\s+un\s+excelente\s+d[ií]a|hasta\s+luego/i;

// w = 0,5 s; los prompts largos piden varios segundos de margen.
const LEADS = { card: "wwwwwwww", code: "wwwwww" } as const;

export function initialSaldoState(): SaldoState {
  return { phase: "menu", retries: 0, succeeded: false };
}

function playDigits(
  response: InstanceType<typeof twilio.twiml.VoiceResponse>,
  digits: string,
  lead: string,
): void {
  const clean = String(digits ?? "").replace(/\D/g, "");
  if (!clean) return;
  response.play({ digits: `${lead}${clean}` });
}

function finish(
  state: SaldoState,
  response: InstanceType<typeof twilio.twiml.VoiceResponse>,
  ok: boolean,
  reason?: SaldoFailReason,
  balanceText?: string,
): BuildSaldoResult {
  response.hangup();
  state.phase = "done";
  state.succeeded = ok;
  if (!ok) state.failReason = reason ?? "unknown";
  if (balanceText) state.balanceText = balanceText;
  return { xml: response.toString(), state, finished: true };
}

function keepListening(
  state: SaldoState,
  response: InstanceType<typeof twilio.twiml.VoiceResponse>,
  actionBaseUrl: string,
): BuildSaldoResult {
  listenThen(response, actionBaseUrl, "auto");
  return { xml: response.toString(), state, finished: false };
}

export function buildSaldoTwiml(params: {
  inputs: SaldoInputs;
  speech: string;
  state: SaldoState | null;
  actionBaseUrl: string;
}): BuildSaldoResult {
  const { inputs, speech, actionBaseUrl } = params;
  const response = new twilio.twiml.VoiceResponse();

  const state: SaldoState = params.state ? { ...params.state } : initialSaldoState();
  if (state.phase === "done") {
    response.hangup();
    return { xml: response.toString(), state, finished: true };
  }

  const s = (speech ?? "").toLowerCase();
  state.lastSpeech = speech;

  if (SERVICE_UNAVAILABLE.test(s)) return finish(state, response, false, "service_unavailable");
  if (TRANSFER.test(s) && !TRANSFER_NEG.test(s)) return finish(state, response, false, "transfer");
  if (NO_BALANCE.test(s)) return finish(state, response, false, "no_balance");

  // Rechazo de tarjeta: se reenvia mientras queden intentos.
  if (CARD_REJECTED.test(s)) {
    if (state.retries < MAX_RETRIES) {
      state.retries++;
      playDigits(response, inputs.card, LEADS.card);
      return keepListening(state, response, actionBaseUrl);
    }
    return finish(state, response, false, "card_rejected");
  }
  if (CODE_REJECTED.test(s)) return finish(state, response, false, "code_rejected");

  if ((isInvalidSpeech(speech) || isUnreceivedSpeech(speech)) && state.retries < MAX_RETRIES) {
    state.retries++;
    return keepListening(state, response, actionBaseUrl);
  }

  switch (state.phase) {
    case "menu":
      if (MENU_CUE.test(s) || CARD_PROMPT.test(speech ?? "")) {
        state.phase = "card";
        state.retries = 0;
      }
      return keepListening(state, response, actionBaseUrl);

    case "card":
      if (CARD_PROMPT.test(speech ?? "") || ACCESS_PROMPT.test(speech ?? "")) {
        playDigits(response, inputs.card, LEADS.card);
        state.phase = "afterCard";
        state.retries = 0;
      }
      return keepListening(state, response, actionBaseUrl);

    case "afterCard":
      if (ACCESS_PROMPT.test(speech ?? "")) {
        playDigits(response, inputs.accessCode, LEADS.code);
        state.phase = "awaitCue";
        state.retries = 0;
      }
      return keepListening(state, response, actionBaseUrl);

    case "awaitCue":
      if (BALANCE_CUE.test(s)) state.phase = "balance";
      else if (END_PROMPT.test(s)) return finish(state, response, false, "no_balance");
      return keepListening(state, response, actionBaseUrl);

    case "balance": {
      const money = (speech ?? "").match(/\$?\s*\d{1,3}(?:[,.]\d{3})*(?:[.,]\d{2})/);
      if (money) {
        state.balanceText = money[0];
        state.phase = "confirm";
      } else if (END_PROMPT.test(s)) {
        return state.balanceText
          ? finish(state, response, true, undefined, state.balanceText)
          : finish(state, response, false, "no_balance");
      }
      return keepListening(state, response, actionBaseUrl);
    }

    case "confirm":
      if (END_PROMPT.test(s)) return finish(state, response, true, undefined, state.balanceText);
      return keepListening(state, response, actionBaseUrl);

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
