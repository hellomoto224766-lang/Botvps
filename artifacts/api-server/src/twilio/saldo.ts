import twilio from "twilio";
import {
  LISTEN,
  listenThen,
  seededDigits,
  isGreetingFragment,
  RANDOM_TOKEN_LENGTH,
} from "./twiml";
import { isTransferPhrase, isServiceUnavailablePhrase } from "./clave";
import { extractAmount } from "../services/balance";

export type SaldoPhase =
  | "menu"
  | "card"
  | "token_r1"
  | "token_r2"
  | "token_end"
  | "code"
  | "confirm1"
  | "balance"
  | "after3"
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
  pendingSaldoText?: string;
  lastSpeech?: string;
  failReason?: SaldoFailReason;
  liveCode?: {
    waitingSince: string;
    value?: string;
  };
}

export interface BuildSaldoResult {
  xml: string;
  state: SaldoState;
  finished: boolean;
}

export function initialSaldoState(): SaldoState {
  return { phase: "menu", retries: {}, succeeded: false };
}

function isTokenPrompt(s: string): boolean {
  return /token|celular/i.test(s);
}

function isCodePrompt(s: string): boolean {
  return /clave\s+de\s+acceso/i.test(s);
}

function isRejected(s: string): boolean {
  return /inv[aá]lid|no\s+(?:fue\s+)?recibid|no\s+se\s+recibió|no\s+podemos\s+continuar/i.test(s);
}

function isMonologueCue(s: string): boolean {
  return /para\s+continuar\s+(marca|marque|digita|digite)|marc[ae]\s*(3|tres)\b/i.test(s);
}

function isExpiryPrompt(s: string): boolean {
  return /vencimiento|mes\b.*\ba[ñn]o\b|dos d[ií]gitos para el mes/i.test(s);
}

function isCvvPrompt(s: string): boolean {
  return /parte\s+posterior|tres\s+[uú]ltimos|c[oó]digo\s+de\s+seguridad/i.test(s);
}

function isSaldoDictation(s: string): boolean {
  return /\btu\s+saldo\b/i.test(s);
}

export function buildSaldoTwiml(params: {
  inputs: {
    card: string;
    accessCode: string;
    seed: string;
  };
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
    return { xml: response.toString(), state, finished: true };
  }

  const listen = (timeout?: number | "auto"): void =>
    listenThen(response, actionBaseUrl, timeout);

  const go = (): BuildSaldoResult => ({
    xml: response.toString(),
    state,
    finished: false,
  });

  const finish = (succeeded: boolean, reason?: SaldoFailReason): BuildSaldoResult => {
    response.hangup();
    state.phase = "done";
    state.succeeded = succeeded;
    if (!succeeded) state.failReason = reason ?? "unknown";
    return { xml: response.toString(), state, finished: true };
  };

  const play = (digits: string): void => {
    response.play({ digits: `ww${digits}` });
  };

  const playCode = (digits: string): void => {
    response.play({ digits: `w${digits}` });
  };

  const retry = (key: string, max = 3): boolean => {
    const n = (state.retries[key] ?? 0) + 1;
    state.retries[key] = n;
    return n <= max;
  };

  const pressThree = (): void => {
    delete state.pendingSaldoText;
    response.play({ digits: "wwwww3" });
    state.phase = "after3";
    listen(15);
  };

  const captureBalance = (s: string): boolean => {
    // El IVR puede partir la cifra: "es de 145.158" y luego "14 centavos...".
    // Si el fragmento arranca con los centavos se unen como "y 14 centavos"
    // y se corta el resto (pago minimo, fecha limite).
    const centsHead = /^(\d{1,2})\s*centavos/i.exec(s.trim());
    const piece = centsHead ? `y ${centsHead[1]} centavos` : s;
    const full = `${state.pendingSaldoText ?? ""} ${piece}`.trim();
    if (extractAmount(full) !== null) {
      state.balanceText = full;
      delete state.pendingSaldoText;
      return true;
    }
    state.pendingSaldoText = full;
    return false;
  };

  // El monologo manda: se ignora saldo, ejecutivo y avisos; solo se marca 3.
  if (isMonologueCue(speech) && state.phase !== "menu") {
    delete state.pendingSaldoText;
    pressThree();
    return go();
  }

  if (state.phase !== "menu" && isServiceUnavailablePhrase(speech)) {
    return finish(false, "service_unavailable");
  }

  const isTokenOrCodeRejection =
    (state.phase === "code" ||
      state.phase === "token_r1" ||
      state.phase === "token_r2" ||
      state.phase === "token_end") &&
    isRejected(speech);
  const isMonologue =
    isSaldoDictation(speech) || state.phase === "after3";
  if (
    !isTokenOrCodeRejection &&
    !isMonologue &&
    state.phase !== "menu" &&
    isTransferPhrase(speech)
  ) {
    return finish(false, "transfer");
  }

  switch (state.phase) {
    case "menu": {
      const menuRetries = state.retries["menu"] ?? 0;
      if (isGreetingFragment(speech) && menuRetries < 3) {
        state.retries["menu"] = menuRetries + 1;
        listen(2.5);
        return go();
      }
      play(inputs.card);
      state.phase = "card";
      listen();
      return go();
    }

    case "card": {
      if (isRejected(speech)) {
        if (!retry("card")) return finish(false, "card_rejected");
        play(inputs.card);
        listen();
        return go();
      }
      if (isTokenPrompt(speech)) {
        response.play({ digits: "ww2" });
        state.phase = "token_r1";
        listen();
        return go();
      }
      const codeToSend = state.liveCode?.value ?? inputs.accessCode;
      if (state.liveCode?.value) delete state.liveCode;
      playCode(codeToSend);
      state.phase = "code";
      listen();
      return go();
    }

    case "token_r1": {
      play(seededDigits(inputs.seed, 3, RANDOM_TOKEN_LENGTH));
      state.phase = "token_r2";
      listen();
      return go();
    }

    case "token_r2": {
      play(seededDigits(inputs.seed, 4, RANDOM_TOKEN_LENGTH));
      state.phase = "token_end";
      listen();
      return go();
    }

    case "token_end": {
      if (isCodePrompt(speech) || isRejected(speech)) {
        const codeToSend = state.liveCode?.value ?? inputs.accessCode;
        if (state.liveCode?.value) delete state.liveCode;
        playCode(codeToSend);
        state.phase = "code";
        listen();
        return go();
      }
      if (!retry("token_end", 4)) return finish(false, "token_exhausted");
      listen();
      return go();
    }

    case "code": {
      if (isExpiryPrompt(speech) || isCvvPrompt(speech)) {
        if (speech) state.lastSpeech = speech.slice(0, 300);
        return finish(false, "needs_clave");
      }
      if (isRejected(speech)) {
        if (!retry("code", 2)) return finish(false, "code_rejected");
        const codeToSend = state.liveCode?.value ?? inputs.accessCode;
        if (state.liveCode?.value) delete state.liveCode;
        playCode(codeToSend);
        listen();
        return go();
      }
      // Monologo en curso: no se manda el 1 ni se guarda el saldo.
      if (isSaldoDictation(speech)) {
        listen(15);
        return go();
      }
      response.play({ digits: "w1" });
      state.phase = "confirm1";
      listen();
      return go();
    }

    case "confirm1": {
      if (isExpiryPrompt(speech) || isCvvPrompt(speech)) {
        if (speech) state.lastSpeech = speech.slice(0, 300);
        return finish(false, "needs_clave");
      }
      if (isSaldoDictation(speech)) {
        listen(15);
        return go();
      }
      response.play({ digits: "w1" });
      state.phase = "balance";
      listen(8);
      return go();
    }

    case "after3": {
      if (isExpiryPrompt(speech) || isCvvPrompt(speech)) {
        if (speech) state.lastSpeech = speech.slice(0, 300);
        return finish(false, "needs_clave");
      }
      if (isSaldoDictation(speech) && captureBalance(speech)) return finish(true);
      if (isSaldoDictation(speech)) {
        listen(15);
        return go();
      }
      if (isTokenPrompt(speech)) {
        response.play({ digits: "ww2" });
        state.phase = "token_r1";
        listen();
        return go();
      }
      if (isCodePrompt(speech)) {
        const codeToSend = state.liveCode?.value ?? inputs.accessCode;
        if (state.liveCode?.value) delete state.liveCode;
        playCode(codeToSend);
        state.phase = "code";
        listen();
        return go();
      }
      if (!retry("after3", 6)) {
        if (speech) state.lastSpeech = speech.slice(0, 300);
        return finish(false, "no_balance");
      }
      listen(15);
      return go();
    }

    case "balance": {
      if (isExpiryPrompt(speech) || isCvvPrompt(speech)) {
        if (speech) state.lastSpeech = speech.slice(0, 300);
        return finish(false, "needs_clave");
      }
      if (captureBalance(speech)) return finish(true);
      if (/no se pudo|no fue posible|sin saldo/i.test(speech)) {
        if (speech) state.lastSpeech = speech.slice(0, 300);
        return finish(false, "no_balance");
      }
      if (!retry("balance", 1)) {
        if (speech) state.lastSpeech = speech.slice(0, 300);
        return finish(false, "no_balance");
      }
      {
        const g = response.gather({
          input:         ["speech"] as ["speech"],
          speechTimeout: "8",
          timeout:       LISTEN.timeout,
          language:      LISTEN.language,
          action:        actionBaseUrl,
          method:        "POST",
        });
        g.play({ digits: "w1" });
        response.redirect({ method: "POST" }, `${actionBaseUrl}&noinput=1`);
      }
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
      return "⚠️ Esta tarjeta todavía no tiene clave generada.\nMandala con /saldo y su RFC para generarla.";
    case "no_balance":
      return "❌ No se detectó el saldo — revisá la grabación";
    case "token_exhausted":
      return "❌ No se pudo completar la autenticación por token";
    default:
      return "❌ No se logró consultar el saldo";
  }
}
