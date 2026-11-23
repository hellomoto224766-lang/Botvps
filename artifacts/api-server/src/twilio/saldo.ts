/**
 * Máquina de estados para el flujo de consulta de saldo (/saldo).
 *
 * Fases:
 *   menu → card → [token_r1 → token_r2 → token_end →] code → balance → done
 *   (confirm1 se omite: los dos "1" se mandan juntos dentro del mismo Gather)
 *
 * Cada fase espera que el IVR hable, detecta frases clave y decide qué tonos
 * enviar a continuación. El estado se persiste en `questionState` entre
 * callbacks de Twilio.
 *
 * Flujo real confirmado por el usuario:
 *   1. Marcar "2" (menú de saldo) al conectar.
 *   2. Esperar "Captura tu número de cuenta, plástico, cliente o crédito".
 *   3. Marcar los 16 dígitos de la tarjeta.
 *   4a. Si el IVR pide token celular: marcar "2" (seleccionar token), luego
 *       dos números al azar que serán rechazados, y el IVR cae al prompt de
 *       clave de acceso estática.
 *   4b. Si el IVR pide la clave directamente: marcarla.
 *   5. Al oír cualquier respuesta: marcar "1".
 *   6. Al oír la siguiente respuesta: marcar "1" de nuevo.
 *   7. El IVR dicta el saldo (se graba la línea).
 */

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

// ── Tipos públicos ───────────────────────────────────────────────────────────

export type SaldoPhase =
  | "menu"        // "2" enviado; esperando "Captura tu número de cuenta..."
  | "card"        // Tarjeta enviada; esperando prompt de token o clave
  | "token_r1"    // "2" enviado (opción token); mandando primer número al azar
  | "token_r2"    // Primer al azar enviado; mandando segundo
  | "token_end"   // Segundo al azar enviado; IVR cae a prompt de clave
  | "code"        // Clave enviada; esperando respuesta del IVR
  | "confirm1"    // IVR respondió; "1" enviado; esperando respuesta
  | "balance"     // "1,1" enviados; escuchando la cifra del saldo
  | "done";       // Saldo capturado o grabación terminada

export type SaldoFailReason =
  | "card_rejected"       // Tarjeta rechazada o bloqueada tras agotar reintentos
  | "transfer"            // IVR transfirió a un agente humano
  | "code_rejected"       // Clave de acceso rechazada tras agotar reintentos
  | "no_balance"          // Saldo no detectado (timeout / no-input)
  | "token_exhausted"     // Baile de token agotó reintentos sin llegar a la clave
  | "service_unavailable" // El banco reportó servicio no disponible
  | "unknown";            // Causa desconocida

export interface SaldoState {
  phase: SaldoPhase;
  /** Número de veces que se reintentó cada fase. */
  retries: Partial<Record<string, number>>;
  succeeded: boolean;
  /**
   * Texto del saldo capturado via speech recognition (fase "balance").
   * Si está presente, NO se necesita procesar la grabación.
   */
  balanceText?: string;
  /** Último speech recibido (útil para diagnosticar fallos en fase balance). */
  lastSpeech?: string;
  /** Causa del fallo (solo presente cuando succeeded=false y phase="done"). */
  failReason?: SaldoFailReason;
  /**
   * Código en vivo esperando ser enviado a la llamada.
   * El bot de Telegram lo inyecta via `findCallAwaitingLiveCode`.
   */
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

// ── Estado inicial ───────────────────────────────────────────────────────────

export function initialSaldoState(): SaldoState {
  return { phase: "menu", retries: {}, succeeded: false };
}

// ── Detectores de frases del IVR ─────────────────────────────────────────────

/** El IVR está pidiendo el número de cuenta / tarjeta. */
function isAccountPrompt(s: string): boolean {
  return /cuenta|plástic|client|crédit/i.test(s);
}

/** El IVR ofrece autenticación con token celular. */
function isTokenPrompt(s: string): boolean {
  return /token|celular/i.test(s);
}

/** El IVR pide la clave de acceso estática (ya agotó el camino de token). */
function isCodePrompt(s: string): boolean {
  return /clave\s+de\s+acceso/i.test(s);
}

/** El IVR reportó que el dato anterior es inválido o no fue recibido. */
function isRejected(s: string): boolean {
  return /inv[aá]lid|no\s+(?:fue\s+)?recibid|no\s+se\s+recibió|no\s+podemos\s+continuar/i.test(s);
}

// ── Función principal ────────────────────────────────────────────────────────

export function buildSaldoTwiml(params: {
  inputs: {
    /** Número de tarjeta de 16 dígitos (descifrado). */
    card: string;
    /** Clave de acceso de 6 dígitos. */
    accessCode: string;
    /** Token del callback (semilla para números al azar del baile de token). */
    seed: string;
  };
  /** SpeechResult que acaba de llegar (vacío en el callback inicial). */
  speech: string;
  /** Estado actual (null = primer callback → se parte de "menu"). */
  state: SaldoState | null;
  /** URL base de los callbacks del Gather (ya incluye el token `?t=...`). */
  actionBaseUrl: string;
}): BuildSaldoResult {
  const { inputs, speech, actionBaseUrl } = params;
  const VoiceResponse = twilio.twiml.VoiceResponse;
  const response = new VoiceResponse();

  // Copia defensiva del estado para no mutar el que viene de la base.
  const state: SaldoState = params.state
    ? { ...params.state, retries: { ...params.state.retries } }
    : initialSaldoState();

  // Repeated callbacks after a terminal result must not reverse its outcome
  // or run the navigation state machine again.
  if (state.phase === "done") {
    response.hangup();
    return { xml: response.toString(), state, finished: true };
  }

  // ── Helpers locales ────────────────────────────────────────────────────────

  /** Escuchar con speechTimeout adaptativo (o un override numérico). */
  const listen = (timeout?: number | "auto"): void =>
    listenThen(response, actionBaseUrl, timeout);

  /** Construir resultado "seguir escuchando". */
  const go = (): BuildSaldoResult => ({
    xml: response.toString(),
    state,
    finished: false,
  });

  /** Colgar definitivamente. */
  const finish = (succeeded: boolean, reason?: SaldoFailReason): BuildSaldoResult => {
    response.hangup();
    state.phase = "done";
    state.succeeded = succeeded;
    if (!succeeded) state.failReason = reason ?? "unknown";
    return { xml: response.toString(), state, finished: true };
  };

  /**
   * Marcar dígitos con pausa previa de 1 s (tarjeta, tokens al azar).
   * El IVR ya está en el colector cuando llega este callback — 1 s es suficiente.
   */
  const play = (digits: string): void => {
    response.play({ digits: `ww${digits}` });
  };

  /**
   * Enviar la clave de acceso con pausa mínima (0.5 s).
   * El speechTimeout="auto" ya garantiza que el IVR terminó de hablar antes
   * de que llegue el callback → el colector DTMF ya está abierto.
   */
  const playCode = (digits: string): void => {
    response.play({ digits: `w${digits}` });
  };

  /**
   * Incrementar el contador de reintentos de una fase.
   * Retorna `true` si todavía hay reintentos disponibles.
   */
  const retry = (key: string, max = 3): boolean => {
    const n = (state.retries[key] ?? 0) + 1;
    state.retries[key] = n;
    return n <= max;
  };

  // ── Detectar servicio no disponible ─────────────────────────────────────
  // "Por el momento el servicio no se encuentra disponible" → colgar de inmediato.
  // Se verifica antes de isTransferPhrase porque la frase de no-servicio también
  // puede contener vocabulario de transferencia.
  if (state.phase !== "menu" && isServiceUnavailablePhrase(speech)) {
    return finish(false, "service_unavailable");
  }

  // ── Detectar transferencia a ejecutivo ────────────────────────────────────
  // Si en cualquier fase (salvo el saludo inicial) el IVR anuncia que va a
  // transferir la llamada, colgar de inmediato antes de que un agente conteste.
  //
  // Excepción — fases de token y code: "Lo sentimos no podemos continuar sin
  // una respuesta válida" coincide con isTransferPhrase pero en estas fases es
  // parte del flujo esperado del baile de token (el IVR rechaza los tokens
  // falsos) o un rechazo del código de acceso. isRejected también lo detecta,
  // así que el switch lo maneja correctamente sin confundirlo con transferencia.
  const isTokenOrCodeRejection =
    (state.phase === "code" ||
      state.phase === "token_r1" ||
      state.phase === "token_r2" ||
      state.phase === "token_end") &&
    isRejected(speech);
  if (!isTokenOrCodeRejection && state.phase !== "menu" && isTransferPhrase(speech)) {
    return finish(false, "transfer");
  }

  // ── Máquina de estados ─────────────────────────────────────────────────────

  switch (state.phase) {
    // ── menu ──────────────────────────────────────────────────────────────────
    // Se llega aquí tras marcar "3". El IVR puede decir el saludo antes de
    // pedir el número de cuenta. Si el speech es solo el saludo, esperamos
    // más (hasta 3 veces); de lo contrario, mandamos la tarjeta.
    case "menu": {
      const menuRetries = state.retries["menu"] ?? 0;
      if (isGreetingFragment(speech) && menuRetries < 3) {
        state.retries["menu"] = menuRetries + 1;
        listen(2.5);
        return go();
      }
      // Se escuchó el prompt de cuenta, o ya esperamos demasiado: mandar tarjeta.
      play(inputs.card);
      state.phase = "card";
      listen();
      return go();
    }

    // ── card ──────────────────────────────────────────────────────────────────
    // Tarjeta enviada. El IVR puede:
    //   a) Rechazarla → reintento (hasta 3 veces) o colgar.
    //   b) Pedir token celular → iniciar baile de token.
    //   c) Pedir clave de acceso directamente → enviarla.
    case "card": {
      if (isRejected(speech)) {
        if (!retry("card")) return finish(false, "card_rejected");
        play(inputs.card);
        listen();
        return go();
      }
      if (isTokenPrompt(speech)) {
        // Seleccionar opción "2" (token celular). Los dos números al azar que
        // siguen serán rechazados a propósito hasta que el IVR caiga al prompt
        // de clave de acceso estática.
        response.play({ digits: "ww2" });
        state.phase = "token_r1";
        listen();
        return go();
      }
      // Prompt de clave (o cualquier otro mensaje) → enviar clave de acceso.
      const codeToSend = state.liveCode?.value ?? inputs.accessCode;
      if (state.liveCode?.value) delete state.liveCode;
      playCode(codeToSend);
      state.phase = "code";
      listen();
      return go();
    }

    // ── token_r1 ─────────────────────────────────────────────────────────────
    // "2" enviado; el IVR pregunta el código del token → mandar número al azar
    // (será rechazado a propósito).
    case "token_r1": {
      play(seededDigits(inputs.seed, 3, RANDOM_TOKEN_LENGTH));
      state.phase = "token_r2";
      listen();
      return go();
    }

    // ── token_r2 ─────────────────────────────────────────────────────────────
    // Primer número al azar enviado; IVR lo rechaza → mandar segundo.
    case "token_r2": {
      play(seededDigits(inputs.seed, 4, RANDOM_TOKEN_LENGTH));
      state.phase = "token_end";
      listen();
      return go();
    }

    // ── token_end ────────────────────────────────────────────────────────────
    // Segundo número al azar enviado. El IVR puede:
    //   a) Pedir la clave de acceso estática → enviarla.
    //   b) Seguir en el menú de token o rechazar → esperar (hasta 4 rondas).
    case "token_end": {
      if (isCodePrompt(speech) || isRejected(speech)) {
        // IVR cayó al prompt de clave de acceso → enviarla.
        const codeToSend = state.liveCode?.value ?? inputs.accessCode;
        if (state.liveCode?.value) delete state.liveCode;
        playCode(codeToSend);
        state.phase = "code";
        listen();
        return go();
      }
      // Todavía en menú de token → escuchar hasta que pida la clave.
      if (!retry("token_end", 4)) return finish(false, "token_exhausted");
      listen();
      return go();
    }

    // ── code ─────────────────────────────────────────────────────────────────
    // Clave de acceso enviada. El IVR responde (acepta o rechaza):
    //   - Rechazo → reintento (hasta 2) o colgar.
    //   - Cualquier otra respuesta → marcar "1" (primer confirm).
    // Límite de 2 (no 3) para colgar antes de que Banorte transfiera al ejecutivo.
    case "code": {
      if (isRejected(speech)) {
        if (!retry("code", 2)) return finish(false, "code_rejected");
        const codeToSend = state.liveCode?.value ?? inputs.accessCode;
        if (state.liveCode?.value) delete state.liveCode;
        playCode(codeToSend);
        listen();
        return go();
      }
      // Aceptada (o respuesta no reconocida) → primer "1" con pausa mínima.
      // El segundo "1" se manda en confirm1 después de que el IVR responda;
      // mandarlos juntos sin round-trip intermedio hace que el Gather dispare
      // con el sub-menú incorrecto y el segundo "1" aterrice en el nivel
      // equivocado del IVR.
      response.play({ digits: "w1" });
      state.phase = "confirm1";
      listen();
      return go();
    }

    // ── confirm1 ─────────────────────────────────────────────────────────────
    // Fallback: si por alguna razón se llega aquí (p.ej. balance retry envió
    // un "1" extra), mandar el segundo "1" y escuchar el saldo.
    case "confirm1": {
      response.play({ digits: "w1" });
      state.phase = "balance";
      listen(8);
      return go();
    }

    // ── balance ──────────────────────────────────────────────────────────────
    // El IVR dicta el saldo. Pueden llegar uno o dos callbacks:
    //   1. El Gather del "code" puede dispararse antes del saldo (cuando el IVR
    //      responde al primer "1" con el sub-menú) → reintentar con un "1" más.
    //   2. Cuando el IVR dice "tu saldo…" → capturar y colgar.
    case "balance": {
      if (/\btu\s+saldo\b/i.test(speech)) {
        const balanceText = speech.trim();
        if (extractAmount(balanceText)) {
          state.balanceText = balanceText;
          return finish(true);
        }
        if (/no\s+se\s+pudo\s+consultar|no\s+fue\s+posible|sin\s+saldo/i.test(balanceText)) {
          return finish(false, "no_balance");
        }
      }
      // No llegó el saldo todavía — un reintento: mandar "1" más y escuchar.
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

// ── Mensajes de fallo para el usuario ────────────────────────────────────────

/**
 * Convierte el `failReason` del estado final del SM en un mensaje en español
 * específico para el usuario de Telegram.
 */
export function saldoFailureMessage(state: SaldoState): string {
  switch (state.failReason) {
    case "card_rejected":
    case "transfer":
      // El IVR rechazó la tarjeta o transfirió a un agente: indica bloqueo de clave.
      return "🥺Lo siento mucho parece que tú tarjeta tiene bloqueo de clave intenta con otra 🙏";
    case "service_unavailable":
      return "😯Parece que el sistema del banco no está disponible en este momento";
    case "code_rejected":
      return "❌ La clave de acceso fue rechazada";
    case "no_balance":
      return "❌ No se detectó el saldo — revisá la grabación";
    case "token_exhausted":
      return "❌ No se pudo completar la autenticación por token";
    default:
      return "❌ No se logró consultar el saldo";
  }
}
