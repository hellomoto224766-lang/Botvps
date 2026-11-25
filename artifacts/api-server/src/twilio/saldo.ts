import { logger } from "../lib/logger";
import twilio from "twilio";
import { listenThen } from "./twiml";
import { isTransferPhrase, isServiceUnavailablePhrase } from "./clave";
import { extractAmount } from "../services/balance";

export type SaldoPhase =
  | "menu"
  | "card"
  | "afterCard"
  | "monologue"
  | "dance"
  | "awaitCue"
  | "balance"
  | "confirm"
  | "done";

export type SaldoFailReason =
  | "card_rejected"
  | "transfer"
  | "code_rejected"
  | "no_balance"
  | "needs_clave"
  | "token_exhausted"
  | "service_unavailable"
  | "unknown";

export interface SaldoState {
  phase: SaldoPhase;
  retries: Partial<Record<string, number>>;
  succeeded: boolean;
  balanceText?: string;
  lastSpeech?: string;
  failReason?: SaldoFailReason;
  danceCount?: number;
  balanceWaits?: number;
}

export interface BuildSaldoResult {
  xml: string;
  state: SaldoState;
  finished: boolean;
}

export function initialSaldoState(): SaldoState {
  return { phase: "menu", retries: {}, succeeded: false };
}

/* ── detectores ── */

const TOKEN = /token|celular/i;
const CODE = /clave\s+de\s+acceso/i;
const CARD = /n[uú]mero\s+de\s+cuenta|pl[aá]stico|cliente\s+o\s+cr[eé]dito/i;
const REJECTED = /inv[aá]lid|no\s+(?:fue\s+)?recibid|no\s+se\s+recibi[oó]|no\s+podemos\s+continuar/i;
const EXPIRY = /vencimiento|dos\s+d[ií]gitos\s+para\s+el\s+mes/i;
const CVV = /parte\s+posterior|tres\s+[uú]ltimos|c[oó]digo\s+de\s+seguridad/i;
const SALDO = /tu\s+saldo\s+(disponible|retenido)|saldo\s+(disponible|retenido)/i;
const CUE_SALDO = /para\s+escuchar\s+tu\s+saldo|escuchar\s+tu\s+saldo/i;
const END_SALDO = /para\s+escuchar\s+nuevamente/i;
const CONTINUAR3 = /para\s+continuar[\s\S]{0,60}?(marca|marque|digita|digite)\s*(3|tres)\b/i;
const MONOLOGO = /saldo\s+a\s+pagar|para\s+no\s+generar\s+intereses|fecha\s+l[ií]mite|pago\s+m[ií]nimo|para\s+cambiar\s+de\s+cuenta/i;

const MAX_DANCE = 3;

// En saldo solo cuenta una transferencia real, no cualquier "ejecutivo".
const TRANSFER = /su\s+llamada\s+ser[aá]|ser[aá]s\s+atendid|transferi|no\s+podemos\s+continuar[\s\S]{0,140}(ejecutiv|transfer)/i;

export function buildSaldoTwiml(params: {
  inputs: { card: string; accessCode: string; seed: string };
  speech: string;
  state: SaldoState | null;
  actionBaseUrl: string;
}): BuildSaldoResult {
  const { inputs, speech, actionBaseUrl } = params;
  const VoiceResponse = twilio.twiml.VoiceResponse;
  const response = new VoiceResponse();

  const state: SaldoState = params.state
    ? { ...params.state, retries: { ...params.state.retries } }
    : initialSaldoState();

  if (state.phase === "done") {
    response.hangup();
    return emit(true);
  }

  const s = (speech ?? "").toLowerCase();

  const listen = (timeout?: number): void =>
    listenThen(response, actionBaseUrl, timeout);

  function emit(finished: boolean): BuildSaldoResult {
    const xml = response.toString();
    const digits = [...xml.matchAll(/<Play digits="([^"]*)"/g)].map((m) => m[1]).join(" , ");
    if (digits) logger.info({ phase: state.phase, digits }, "play_digits");
    return { xml, state, finished };
  };

  const go = (): BuildSaldoResult => emit(false);

  const finish = (ok: boolean, reason?: SaldoFailReason): BuildSaldoResult => {
    response.hangup();
    state.phase = "done";
    state.succeeded = ok;
    if (!ok) state.failReason = reason ?? "unknown";
    if (!ok && speech) state.lastSpeech = speech.slice(0, 300);
    return { xml: response.toString(), state, finished: true };
  };

  const retry = (key: string, max: number): boolean => {
    const n = state.retries[key] ?? 0;
    if (n >= max) return false;
    state.retries[key] = n + 1;
    return true;
  };

  const sendCode = (): BuildSaldoResult => {
    const code = String(inputs.accessCode ?? "").replace(/[^0-9*#]/g, "");
    response.play({ digits: `wwww${code}` });
    state.phase = "awaitCue";
    state.danceCount = 0;
    listen();
    return go();
  };

  const startDance = (): BuildSaldoResult => {
    response.play({ digits: "wwww2" });
    state.phase = "dance";
    state.danceCount = 1;
    listen();
    return go();
  };

  const pressThree = (): BuildSaldoResult => {
    response.play({ digits: "wwww3" });
    state.phase = "afterCard";
    listen();
    return go();
  };

  const capture = (): boolean => {
    const i = s.search(/\btu\s+saldo\b/);
    if (i < 0) return false;
    const tramo = s.slice(i).split(/para\s+escuchar\s+nuevamente/)[0] ?? "";
    state.balanceText = `${state.balanceText ?? ""} ${tramo}`.trim();
    return extractAmount(state.balanceText) !== null;
  };

  /* ── servicio caído: cortar siempre ── */
  if (state.phase !== "menu" && isServiceUnavailablePhrase(speech)) {
    return finish(false, "service_unavailable");
  }

  /* ── el monólogo manda: se ignora todo y solo se busca el 3 ── */
  if (state.phase === "monologue" || state.phase === "afterCard") {
    if (CONTINUAR3.test(speech)) return pressThree();
  }

  /* ── transferencia: solo fuera del monólogo, la espera y el saldo ── */
  const zonaTransferible =
    state.phase !== "menu" &&
    state.phase !== "monologue" &&
    state.phase !== "awaitCue" &&
    state.phase !== "balance" &&
    !(state.phase === "afterCard" && MONOLOGO.test(speech));
  if (zonaTransferible && TRANSFER.test(speech)) {
    return finish(false, "transfer");
  }

  switch (state.phase) {
    case "menu": {
      response.play({ digits: "ww2" });
      state.phase = "card";
      listen();
      return go();
    }

    case "card": {
      if (REJECTED.test(s) && !CARD.test(s)) {
        if (!retry("card", 2)) return finish(false, "card_rejected");
        response.play({ digits: `wwwwww${inputs.card}` });
        listen();
        return go();
      }
      if (TOKEN.test(s) && !CARD.test(s)) return startDance();
      if (CODE.test(s)) return sendCode();
      if (CARD.test(s)) {
        response.play({ digits: `wwwwww${inputs.card}` });
        state.phase = "afterCard";
        listen();
        return go();
      }
      if (!retry("card_wait", 5)) return finish(false, "card_rejected");
      listen(15);
      return go();
    }

    case "afterCard": {
      // Tarjeta rechazada: reenviarla.
      if (REJECTED.test(s) && !CARD.test(s) && !CODE.test(s) && !TOKEN.test(s)) {
        if (!retry("card", 3)) return finish(false, "card_rejected");
        response.play({ digits: `wwwwww${inputs.card}` });
        listen();
        return go();
      }
      if (TOKEN.test(s)) return startDance();
      if (CODE.test(s)) return sendCode();
      if (SALDO.test(s)) {
        state.phase = "balance";
        state.balanceWaits = 0;
        listen(10);
        return go();
      }
      if (EXPIRY.test(s) || CVV.test(s)) return finish(false, "needs_clave");
      if (MONOLOGO.test(s) || CONTINUAR3.test(s)) {
        state.phase = "monologue";
        listen(20);
        return go();
      }
      if (!retry("after_card_wait", 8)) return finish(false, "no_balance");
      listen(15);
      return go();
    }

    case "monologue": {
      if (EXPIRY.test(s) || CVV.test(s)) return finish(false, "needs_clave");
      if (TOKEN.test(s)) return startDance();
      if (CODE.test(s)) return sendCode();
      if (!retry("monologue", 10)) return finish(false, "no_balance");
      listen(20);
      return go();
    }

    case "dance": {
      if (CODE.test(s)) return sendCode();
      if (TOKEN.test(s) || REJECTED.test(s)) {
        const n = state.danceCount ?? 0;
        if (n < MAX_DANCE) {
          response.play({ digits: "ww2" });
          state.danceCount = n + 1;
          listen();
          return go();
        }
        // Baile agotado: el IVR sigue insistiendo → contar y eventualmente cortar.
        if (!retry("dance", 12)) return finish(false, "token_exhausted");
        listen(15);
        return go();
      }
      if (EXPIRY.test(s) || CVV.test(s)) return finish(false, "needs_clave");
      if (!retry("dance", 8)) return finish(false, "token_exhausted");
      listen(15);
      return go();
    }

    case "awaitCue": {
      if (EXPIRY.test(s) || CVV.test(s)) return finish(false, "needs_clave");
      if (CUE_SALDO.test(s) || /marca\s*(1|uno)\b/.test(s)) {
        response.play({ digits: "wwww1wwww1" });
        state.phase = "balance";
        state.balanceWaits = 0;
        listen(10);
        return go();
      }
      if (REJECTED.test(s)) {
        if (!retry("code", 2)) return finish(false, "code_rejected");
        return sendCode();
      }
      if (!retry("await_cue", 8)) return finish(false, "no_balance");
      listen(15);
      return go();
    }

    case "balance": {
      if (/no\s+se\s+pudo\s+consultar|no\s+est[aá]\s+disponible|no\s+fue\s+posible/i.test(s)) {
        return finish(false, "no_balance");
      }
      if (capture()) {
        if (END_SALDO.test(s)) return finish(true);
        state.balanceWaits = (state.balanceWaits ?? 0) + 1;
        if (state.balanceWaits >= 2) return finish(true);
        listen(10);
        return go();
      }
      if (SALDO.test(s) || /pesos|centavos/i.test(s)) {
        state.balanceWaits = (state.balanceWaits ?? 0) + 1;
        if (state.balanceWaits >= 3) return finish(false, "no_balance");
        listen(10);
        return go();
      }
      if (!retry("balance", 2)) return finish(false, "no_balance");
      listen(10);
      return go();
    }

    default:
      return finish(false, "unknown");
  }
}

export function saldoFailureMessage(state: SaldoState): string {
  switch (state.failReason) {
    case "card_rejected":
    case "transfer":
      return "🥺Lo siento mucho parece que tú tarjeta tiene bloqueo de clave intenta con otra 🙏";
    case "service_unavailable":
      return "😯Parece que el sistema del banco no está disponible en este momento";
    case "code_rejected":
      return "❌ La clave de acceso fue rechazada";
    case "needs_clave":
      return "⚠️ El IVR pidió clave o vencimiento: esta tarjeta no tiene clave asignada.\nMandala con /saldo y su RFC para generarla.";
    case "no_balance":
      return "❌ No se detectó el saldo — revisá la grabación";
    case "token_exhausted":
      return "❌ No se pudo completar la autenticación por token";
    default:
      return "❌ No se logró consultar el saldo";
  }
}