import twilio from "twilio";
import {
  isInvalidSpeech,
  listenThen,
} from "./twiml";

/**
 * Datos que el usuario envía en el comando /clave. `card` (16 dígitos) se guarda
 * en la columna `extension` reutilizando el flujo de llamada existente.
 *
 * Origen de cada dato:
 *   card / expiry / cvv → tecleados por el usuario en Telegram junto con el RFC.
 *   birthDate / age     → derivados del RFC (posiciones 5-10 = AAMMDD).
 *   nip / phone / cp    → FIJOS para toda la operación (ver constantes abajo).
 */
export interface ClaveInputs {
  /** Número de tarjeta de 16 dígitos. */
  card: string;
  /** Vencimiento MMAA (2 mes + 2 año). */
  expiry: string;
  /** Número de 3 dígitos (tipo CVV). */
  cvv: string;
  /** NIP de la tarjeta (4 dígitos). */
  nip: string;
  /** Fecha de nacimiento DDMMAAAA (8 dígitos). */
  birthDate: string;
  /** Edad de 2 dígitos. Fallback si `birthDate` falta. */
  age: string;
  /** Código postal de 5 dígitos. */
  postalCode: string;
  /** Teléfono registrado de 10 dígitos. */
  phone: string;
}

/**
 * Datos FIJOS de la operación. El IVR los pide igual en todas las tarjetas, así
 * que no se capturan por llamada: se usan como valor de respaldo siempre que la
 * fila de la llamada no traiga uno propio (p. ej. tras un reintento o un borrado
 * de columnas sensibles).
 */
export const FIXED_CLAVE_NIP = "2402";
export const FIXED_CLAVE_PHONE = "9994357898";
export const FIXED_CLAVE_CP = "86250";

/**
 * Estado mutable de la llamada de clave. Se persiste en `call_logs.question_state`
 * y se lee/reescribe en cada callback de Twilio (que son secuenciales por
 * llamada, así que el read-modify-write es seguro).
 *
 * Fases: greeting → prefix → questionnaire → confirm → done.
 */
export interface ClaveState {
  phase: "greeting" | "prefix" | "questionnaire" | "confirm" | "verify" | "done";
  /** Próximo paso del prefijo a enviar (índice en `buildClavePrefix`). */
  prefixStep: number;
  /** Cuántas veces se respondió cada tema dentro de la llamada. */
  attempts: Record<string, number>;
  /** Callbacks consumidos en el cuestionario (tope anti-bucle). */
  qcount: number;
  /** Si ya se logró programar la clave nueva. */
  succeeded: boolean;
  /**
   * true mientras estamos en el baile del token: el IVR pide un código que el
   * bot no puede generar, así que se mandan tokens falsos hasta que avance.
   */
  tokenDancing: boolean;
  /** Tokens falsos enviados en el baile (tope anti-bucle). */
  tokenDancingCount?: number;
  /**
   * Razón de fallo opcional. "service_unavailable" cuando el IVR reportó que
   * su sistema no está disponible (vs. un rechazo de datos del usuario).
   */
  failReason?: "service_unavailable" | "card_blocked" | "clave_already_set" | "clave_block" | "card_invalid" | "invalid_prefix_response" | "question_attempts_exhausted" | "questionnaire_limit" | "verification_failed" | "ivr_hangup" | "combos_exhausted" | "twilio_call_failed";
  /**
   * Fragmento de lo que dijo el IVR cuando se detectó `failReason`.
   * Útil para diagnóstico: se muestra en la notificación de Telegram.
   */
  failPhrase?: string;
  /**
   * Última frase que dijo el IVR antes de que el bot colgara por fallo
   * (recorte de hasta 200 caracteres). Se muestra en la notificación de
   * Telegram para ayudar a diagnosticar qué rechazó el banco.
   */
  lastSpeech?: string;
  /**
   * Respuestas fijas para las preguntas de opción en esta combinación de
   * reintento. Si una clave está presente, se usa ese valor durante toda la
   * llamada. Ausente en la llamada inicial (usa la configuración base).
   */
  combo?: Partial<Record<string, string>>;
  /**
   * Índice en CLAVE_COMBINATIONS (0-based). undefined = llamada inicial sin
   * combo fijo. Se usa en handleStatus para decidir el próximo reintento.
   */
  comboIndex?: number;
  /**
   * Si es `true`, al completar exitosamente el flujo de clave se lanza
   * automáticamente una llamada de saldo con la misma tarjeta (flujo /saldo
   * combinado). La notificación de clave se suprime; el usuario solo recibe
   * la grabación del saldo.
   */
  pendingSaldo?: boolean;
}

/**
 * Combinación fija de respuestas para un reintento automático de /clave.
 * Las cuatro variables independientes generan 2^4 = 16 combinaciones;
 * otrasTarjetas se deriva de cuantasTarjetas (0 → "2", 1 → "1").
 */
export interface ClaveCombination {
  cuantasTarjetas: string;
  compra: string;
  retiros: string;
  hipotecario: string;
  otrasTarjetas: string;
}

/**
 * Combinaciones a probar en reintentos automáticos (en orden de prioridad).
 * Cada campo corresponde exactamente al dígito que se marca en el IVR.
 *
 *   compra:         "1" = sí realizó compras,          "2" = no realizó compras
 *   retiros:        "1" = sí realizó retiros en cajero, "0" = no realizó retiros
 *   cuantasTarjetas:"1" = tiene 1 tarjeta adicional,   "0" = sin tarjetas adicionales
 *   otrasTarjetas:  "1" = sí hay otras (cuantasTarjetas=1), "2" = no hay otras (=0)
 *   hipotecario:    "1" = tiene crédito hipotecario,   "2" = no tiene
 *
 * Las 4 variables independientes generan 2^4 = 16 combinaciones totales.
 * Orden: de menor a mayor complejidad del perfil (las más comunes primero).
 *
 * Grupo A – sin retiros · sin hipotecario  (~70 % de los titulares)
 * Grupo B – con retiros · sin hipotecario
 * Grupo C – sin retiros · con hipotecario
 * Grupo D – con retiros · con hipotecario
 */
export const CLAVE_COMBINATIONS: readonly ClaveCombination[] = [
  // ── Grupo A: sin retiros · sin hipotecario ──────────────────────────────
  // Combo 0: base (sin compras · sin tarjetas adicionales)
  { compra: "2", retiros: "0", cuantasTarjetas: "0", otrasTarjetas: "2", hipotecario: "2" },
  // Combo 1: con tarjeta adicional
  { compra: "2", retiros: "0", cuantasTarjetas: "1", otrasTarjetas: "1", hipotecario: "2" },
  // Combo 2: realizó compras · sin tarjeta adicional
  { compra: "1", retiros: "0", cuantasTarjetas: "0", otrasTarjetas: "2", hipotecario: "2" },
  // Combo 3: realizó compras · con tarjeta adicional
  { compra: "1", retiros: "0", cuantasTarjetas: "1", otrasTarjetas: "1", hipotecario: "2" },

  // ── Grupo B: con retiros · sin hipotecario ──────────────────────────────
  // Combo 4: realizó retiros · sin compras · sin tarjeta adicional
  { compra: "2", retiros: "1", cuantasTarjetas: "0", otrasTarjetas: "2", hipotecario: "2" },
  // Combo 5: realizó retiros · sin compras · con tarjeta adicional
  { compra: "2", retiros: "1", cuantasTarjetas: "1", otrasTarjetas: "1", hipotecario: "2" },
  // Combo 6: realizó retiros · realizó compras · sin tarjeta adicional
  { compra: "1", retiros: "1", cuantasTarjetas: "0", otrasTarjetas: "2", hipotecario: "2" },
  // Combo 7: realizó retiros · realizó compras · con tarjeta adicional
  { compra: "1", retiros: "1", cuantasTarjetas: "1", otrasTarjetas: "1", hipotecario: "2" },

  // ── Grupo C: sin retiros · con hipotecario ──────────────────────────────
  // Combo 8:  sin compras · sin tarjeta adicional · hipotecario
  { compra: "2", retiros: "0", cuantasTarjetas: "0", otrasTarjetas: "2", hipotecario: "1" },
  // Combo 9:  sin compras · con tarjeta adicional · hipotecario
  { compra: "2", retiros: "0", cuantasTarjetas: "1", otrasTarjetas: "1", hipotecario: "1" },
  // Combo 10: realizó compras · sin tarjeta adicional · hipotecario
  { compra: "1", retiros: "0", cuantasTarjetas: "0", otrasTarjetas: "2", hipotecario: "1" },
  // Combo 11: realizó compras · con tarjeta adicional · hipotecario
  { compra: "1", retiros: "0", cuantasTarjetas: "1", otrasTarjetas: "1", hipotecario: "1" },

  // ── Grupo D: con retiros · con hipotecario ──────────────────────────────
  // Combo 12: realizó retiros · sin compras · sin tarjeta · hipotecario
  { compra: "2", retiros: "1", cuantasTarjetas: "0", otrasTarjetas: "2", hipotecario: "1" },
  // Combo 13: realizó retiros · sin compras · con tarjeta · hipotecario
  { compra: "2", retiros: "1", cuantasTarjetas: "1", otrasTarjetas: "1", hipotecario: "1" },
  // Combo 14: realizó retiros · realizó compras · sin tarjeta · hipotecario
  { compra: "1", retiros: "1", cuantasTarjetas: "0", otrasTarjetas: "2", hipotecario: "1" },
  // Combo 15: realizó retiros · realizó compras · con tarjeta · hipotecario
  { compra: "1", retiros: "1", cuantasTarjetas: "1", otrasTarjetas: "1", hipotecario: "1" },
];

/** Máximo de llamadas de clave por tarjeta: una inicial y cinco reintentos. */
export const MAX_CLAVE_CALL_ATTEMPTS = 6;

export function initialClaveState(): ClaveState {
  return {
    phase: "greeting",
    prefixStep: 0,
    attempts: {},
    qcount: 0,
    succeeded: false,
    tokenDancing: false,
  };
}

/** Tope de callbacks del cuestionario para no quedar en bucle infinito. */
export const MAX_QUESTION_CALLBACKS = 40;

/**
 * Lógica del bot de origen: usar el VAD adaptativo de Twilio. Los prompts de
 * vencimiento, CVV y NIP tienen una ventana DTMF corta; un timeout numérico
 * agrega retraso y hace que los tonos lleguen después de que el banco cierre el
 * colector.
 */
const QUESTIONNAIRE_SPEECH_TIMEOUT: "auto" = "auto";

/** Tokens falsos máximos antes de rendirse con el baile del token. */
const MAX_TOKEN_DANCE = 2;

/** Preguntas / prompts que el flujo puede recibir, en orden impredecible. */
export type QuestionKey =
  | "token"
  | "card"
  | "vencimiento"
  | "cvv"
  | "fechaNac"
  | "edad"
  | "cp"
  | "nip"
  | "telefono"
  | "retiros"
  | "tarjetasCredito"
  | "cuantasTarjetas"
  | "otrasTarjetas"
  | "compra"
  | "otraCompra"
  | "hipotecario"
  | "automotriz"
  | "banca";

/** Preguntas de datos personales: si las rechaza, NO se reintenta (se sigue). */
const PERSONAL_KEYS: ReadonlySet<QuestionKey> = new Set([
  "fechaNac",
  "edad",
  "cp",
  "nip",
  "telefono",
]);

/**
 * Respuesta DTMF por pregunta de opción según el intento `[1er, repetición]`.
 *
 * Si Banorte repite una pregunta en la misma llamada, se vuelve a marcar el
 * mismo valor: la repetición se interpreta como DTMF no capturado a tiempo.
 * Las respuestas solo cambian cuando comienza una llamada con otro combo.
 */
const OPTION_ANSWERS: Record<
  | "retiros"
  | "tarjetasCredito"
  | "cuantasTarjetas"
  | "otrasTarjetas"
  | "compra"
  | "otraCompra"
  | "hipotecario"
  | "automotriz",
  readonly [string, string]
> = {
  retiros:         ["0", "0"],
  tarjetasCredito: ["2", "2"],
  cuantasTarjetas: ["0", "0"],
  otrasTarjetas:   ["2", "2"],
  compra:          ["2", "2"],
  otraCompra:      ["2", "2"],
  hipotecario:     ["2", "2"],
  automotriz:      ["2", "2"],
};

/**
 * Clasifica la pregunta a partir de lo que dijo la contestadora. El orden de los
 * `if` importa: las variantes específicas se matchean ANTES que las genéricas
 * (p. ej. "crédito hipotecario" antes que "tarjeta de crédito"; "otra compra"
 * antes que "compra"; "otras tarjetas" antes que "tarjeta de crédito").
 */
export function classifyQuestion(speech: string): QuestionKey | null {
  const s = (speech ?? "").toLowerCase();
  if (!s.trim()) return null;
  // Reto de token celular (aparece de forma intermitente): "genera tu token
  // celular / ingresa el código de tu token". Se detecta por la palabra "token".
  if (/token/.test(s)) return "token";
  if (/hipotecari/.test(s)) return "hipotecario";
  if (/automotriz|autom[oó]vil|cr[eé]dito\s+auto/.test(s)) return "automotriz";
  if (/otra\s+compra|otro\s+consumo/.test(s)) return "otraCompra";
  // "¿cuántas tarjetas de crédito cuenta?" es de CANTIDAD (se responde con un
  // número), va ANTES de otrasTarjetas y de la regla genérica /tarjeta/.
  // OJO: el prompt del CVV dice "después del número de tarjeta, aparecen tres
  // últimos números" (singular, SIN "de crédito"), así que NO basta "número de
  // tarjeta": eso lo clasificaría mal como cantidad (mandando "0" en vez del CVV
  // → "la información no es correcta"). La pregunta de cantidad real dice "digite
  // el número de tarjetas de crédito ... de las que es titular" (plural + "de
  // crédito"), que sí se distingue del CVV.
  if (
    /cu[aá]nt\w*\s+tarjeta|cantidad\s+de\s+tarjeta|n[uú]mero\s+de\s+tarjetas\s+de\s+cr[eé]dito|digite.*n[uú]mero.*tarjeta/.test(
      s,
    )
  )
    return "cuantasTarjetas";
  // "¿Manejas tarjetas adicionales de plástico con el cual ingresaste?"
  // La frase real del IVR usa "adicional(es)", no "otras tarjetas", así que
  // también matcheamos esa variante para no dejarla sin respuesta.
  if (/otra[s]?\s+tarjeta|tarjeta[s]?\s+adicional|adicional.*tarjeta|manejas\s+tarjeta/.test(s)) return "otrasTarjetas";
  // Datos de la tarjeta que el IVR pide en la asignación. Van ANTES de la regla
  // genérica de "tarjeta" porque esas frases también mencionan "tarjeta".
  //
  // IMPORTANTE — orden deliberado:
  //   1. nacimiento VA PRIMERO: su prompt dice "...para el mes y cuatro dígitos
  //      para el año", que contiene "año" y falsamente dispararía "vencimiento"
  //      si se chequeara después.
  //   2. vencimiento: "año" solo es suficiente cuando ya se descartó nacimiento
  //      (el IVR puede entregar únicamente la cola "dos dígitos para el año").
  if (/nacimiento/.test(s)) return "fechaNac";
  if (/vencimiento|\bmes\b.*\ba[ñn]o\b|\ba[ñn]o\b.*\bmes\b|\ba[ñn]o\b/.test(s)) return "vencimiento";
  if (
    /parte\s+posterior|tres\s+[uú]ltimos|c[oó]digo\s+de\s+seguridad|informaci[oó]n\s+de\s+tu\s+tarjeta/.test(
      s,
    )
  )
    return "cvv";
  if (/postal/.test(s)) return "cp";
  // Teléfono registrado: "marca el número telefónico que registraste a 10 dígitos".
  if (/tel[eé]f[oó]n/.test(s)) return "telefono";
  if (/\bedad\b/.test(s)) return "edad";
  if (/retiro/.test(s)) return "retiros";
  // NIP: antes de la regla genérica de "tarjeta" (el IVR dice "el NIP de tu
  // tarjeta"). Twilio lo transcribe como "nip", "nid", "nick" o "mip".
  if (/\bnip\b|\bnid\b|\bnick\b|\bmip\b/.test(s)) return "nip";
  // Re-solicitud de la tarjeta (rechazada): "captura tu número de cuenta,
  // plástico...". Va antes de la regla genérica de "tarjeta" para no confundir
  // un rechazo de tarjeta con la pregunta "¿tienes tarjetas de crédito?".
  // Se exige contexto de captura ("captura ..." o "número de cuenta"); NO basta
  // con "plástico" suelto, porque el monólogo dice "tener a la mano tu tarjeta o
  // plástico" (un aviso, no la captura) y reenviaría la tarjeta a destiempo.
  //
  // El IVR puede combinar el anuncio del menú ("obtener o cambiar tu clave de
  // acceso, marca 2") con el prompt de tarjeta ("captura tu número de cuenta,
  // plástico, cliente o crédito") en UN SOLO bloque de voz, seguido de
  // "tu llamada será transferida a un ejecutivo". En ese caso NO llega un
  // callback limpio posterior: hay que disparar la tarjeta aquí mismo.
  // La presencia de "captura tu número de cuenta" es señal suficiente.
  if (/n[uú]mero\s+de\s+cuenta|captura.*(n[uú]mero|pl[aá]stico|tarjeta)/.test(s))
    return "card";
  // NOTA: la cola del prompt de tarjeta ("para regresar al menú anterior, marca
  // asterisco") se eliminó de aquí porque esa misma frase aparece en menús de
  // navegación del IVR DESPUÉS de que la tarjeta ya fue enviada (p. ej. "En este
  // momento marca dos para regresar al menú anterior marca asterisco"), lo que
  // causaba un reenvío falso de los dígitos → "opción inválida". Con la pausa de
  // 3 s (wwwwww), el IVR recibe la tarjeta correctamente en el primer intento; si
  // no la recibe, vuelve a pedir el prompt completo ("captura tu número de cuenta…")
  // que sí tiene contexto de captura y se clasifica arriba.
  if (/banca|banco\s+en\s+l[ií]nea/.test(s)) return "banca";
  // Genérica de tarjeta: exige "tarjeta(s) de crédito" para no matchear avisos
  // como "tener a la mano tu tarjeta o plástico".
  if (/tarjeta[s]?\s+de\s+cr[eé]dito/.test(s)) return "tarjetasCredito";
  if (/compra|consumo/.test(s)) return "compra";
  return null;
}

/**
 * ¿El IVR confirmó que la clave fue creada exitosamente?
 * Esta es la confirmación REAL (después de que el usuario reingresó la clave).
 * Solo esta frase garantiza que el banco guardó la nueva clave.
 */
export function isClaveCreatedPhrase(speech: string): boolean {
  const s = (speech ?? "").toLowerCase();
  return (
    /clave.*creada/.test(s) ||
    // Requiere verbo auxiliar para distinguir "fue asignada" (éxito) de
    // "tenías asignada anteriormente" (rechazo por clave repetida).
    /clave\s+(fue|ha\s+sido|ha\s+quedado)\s+asignada/.test(s) ||
    /clave.*generada/.test(s) ||
    /creada\s+exitosamente/.test(s) ||
    /asignada\s+exitosamente/.test(s) ||
    /ha\s+sido\s+creada/.test(s) ||
    /fue\s+creada/.test(s) ||
    /se\s+ha\s+generado/.test(s) ||
    // "nueva clave fue/ha sido asignada" — igual: requiere verbo auxiliar.
    /nueva\s+clave\s+(fue|ha\s+sido)\s+asignada/.test(s)
  );
}

/**
 * ¿El IVR rechazó la nueva clave porque es igual a la que ya tenía asignada?
 * Frase exacta: "Tu nueva clave no puede ser igual a la que tenías asignada anteriormente".
 * Cuando ocurre, la clave actual YA FUNCIONA — no tiene sentido reintentar con
 * otro combo porque el banco seguirá rechazando cualquier clave que ya exista.
 */
export function isSameClavePhrase(speech: string): boolean {
  const s = (speech ?? "").toLowerCase();
  return (
    /no puede ser igual a la que ten[ií]as asignada/.test(s) ||
    /clave.*igual.*asignada anteriorment/.test(s)
  );
}

/**
 * ¿La contestadora llegó al paso de definir la clave nueva? Ese mensaje dice que
 * la clave debe tener 6 dígitos y no ser igual a la anterior.
 */
export function isSuccessPhrase(speech: string): boolean {
  const s = (speech ?? "").toLowerCase();
  return (
    /6\s*d[ií]gitos/.test(s) ||
    /seis\s*d[ií]gitos/.test(s) ||
    /no debe ser igual a la anterior/.test(s) ||
    /nueva clave/.test(s) ||
    // "su clave no puede tener más de 2 números consecutivos" — aviso que
    // precede al prompt de captura de clave nueva. NO usar "recordamos" solo
    // porque aparece también en el monólogo informativo del inicio de la llamada.
    /consecutiv/.test(s) ||
    // Imperativo del paso de asignación ("Marca tu número de clave de acceso"),
    // por si la transcripción no incluye la frase de "seis dígitos".
    /marca\s+tu\s+(n[uú]mero\s+de\s+)?clave/.test(s)
  );
}

/**
 * ¿El IVR avisó que su sistema no está disponible en este momento?
 * Frase típica: "Por el momento el servicio no se encuentra disponible."
 * Es diferente a un rechazo de datos: no es culpa del usuario, hay que
 * reintentar más tarde.
 */
export function isServiceUnavailablePhrase(speech: string): boolean {
  const s = (speech ?? "").toLowerCase();
  if (!s.trim()) return false;
  return (
    /servicio no se encuentra disponible/.test(s) ||
    /servicio no est[aá] disponible/.test(s) ||
    /por el momento.*no.*disponible/.test(s) ||
    /en este momento.*no.*disponible/.test(s) ||
    /sistema no est[aá] disponible/.test(s) ||
    /no podemos atender/.test(s) ||
    /temporalmente fuera de servicio/.test(s)
  );
}

/**
 * ¿La contestadora está por transferir la llamada a un humano (asesor, operador,
 * ejecutivo)? El bot no puede hablar con una persona, así que si detecta esto
 * hay que colgar de inmediato. La señal más fuerte es el verbo "transferir".
 */
export function isTransferPhrase(speech: string): boolean {
  const s = (speech ?? "").toLowerCase();
  if (!s.trim()) return false;
  // "su llamada será…" basta por sí solo: colgar antes de llegar a "ejecutivo".
  if (/su\s+llamada\s+ser[aá]/.test(s)) return true;
  // "transferida/le transferimos" también.
  if (/transferi/.test(s)) return true;
  // Cola de espera con agente: el IVR enrutó la llamada y está reproduciendo
  // mensajes de espera. El bot no puede hablar con una persona → colgar.
  // Frase típica: "nuestros ejecutivos continúan ocupados, en cuanto alguno
  // de ellos esté disponible con gusto le atenderá".
  if (/ejecutivos?\s+(continu[aá]n\s+)?ocupados/.test(s)) return true;
  if (/no\s+cuelgue\s+su\s+llamada.{0,80}ejecutivos?/.test(s)) return true;
  // Abandono del IVR por falta de respuesta: "en un momento serás atendido
  // por uno de nuestros ejecutivos" — el IVR rindió y transfiere al agente.
  if (/ser[aá]s\s+atendid\w*.{0,30}ejecutiv/.test(s)) return true;
  // "no podemos continuar sin una respuesta válida" → la llamada va a agente.
  if (/no\s+podemos\s+continuar\s+sin\s+una\s+respuesta/.test(s)) return true;
  // Cualquier mención de un humano que atiende la llamada basta para colgar.
  // No se requiere verbo de conexión: si el IVR nombra a un ejecutivo o asesor
  // en cualquier contexto (cola de espera, bloqueo, no respuesta) es señal de
  // transferencia real y el bot no puede hablar con una persona.
  if (/asesor|ejecutivo|operador|representante|agente/.test(s)) return true;
  return false;
}

/**
 * Valor a marcar para una pregunta de dato personal.
 *
 * La edad se recalcula en el momento de la llamada a partir del nacimiento
 * (derivado del RFC) para evitar que un cumpleaños entre el alta y la llamada
 * deje la edad vieja. NIP, teléfono y CP caen a los valores fijos si la fila
 * no los trae (p. ej. un reintento que ya perdió las columnas).
 */
function personalValue(key: QuestionKey, inputs: ClaveInputs): string {
  switch (key) {
    case "fechaNac":
      return inputs.birthDate;
    case "edad": {
      // birthDate viene en formato DDMMYYYY (8 dígitos).
      if (inputs.birthDate?.length === 8) {
        const dd   = Number(inputs.birthDate.slice(0, 2));
        const mm   = Number(inputs.birthDate.slice(2, 4));
        const yyyy = Number(inputs.birthDate.slice(4, 8));
        const now  = new Date();
        let age = now.getFullYear() - yyyy;
        if (now.getMonth() + 1 < mm || (now.getMonth() + 1 === mm && now.getDate() < dd)) age--;
        return String(Math.max(0, age)).padStart(2, "0");
      }
      return inputs.age || "";
    }
    case "cp":
      return inputs.postalCode || FIXED_CLAVE_CP;
    case "nip":
      return inputs.nip || FIXED_CLAVE_NIP;
    case "telefono":
      return inputs.phone || FIXED_CLAVE_PHONE;
    default:
      return "";
  }
}

/**
 * ¿Tiene banca por internet?
 * "1" si el IVR pidió token celular (el titular sí tiene banca en línea).
 * "2" si el IVR no pidió token (el titular NO tiene banca en línea).
 */
function bancaValue(includeToken: boolean, _attempt: number): string {
  return includeToken ? "1" : "2";
}

export interface ClavePrefix {
  /** Tonos a enviar, en orden (un string por paso). */
  responses: string[];
  /**
   * Pasos del prefijo en los que hay que IGNORAR un "inválido" de la
   * contestadora. Hoy vacío: el prefijo solo navega el menú y captura la tarjeta.
   */
  ignoreInvalid: Set<number>;
}

/**
 * Secuencia FIJA previa a la asignación: navegar el menú y capturar la tarjeta.
 *
 *   5 → 2 → 16 dígitos de la tarjeta
 *
 * A partir de ahí el flujo es REACTIVO (guiado por lo que dice la contestadora,
 * ver `buildClaveTwiml`): el reto de token celular, el vencimiento (MMAA) y el
 * CVV se responden según el prompt que llega, NO por posición. El reto de token
 * aparece de forma intermitente; si se respondiera por posición, correría el
 * vencimiento/CVV un paso y el IVR los rechazaría hasta transferir a un humano.
 */
export function buildClavePrefix(_inputs?: ClaveInputs): ClavePrefix {
  // Prefijo de navegación de menú únicamente.
  // La tarjeta la envía el cuestionario cuando el IVR la pide explícitamente
  // ("captura tu número de cuenta…"), lo que evita enviarla en el momento
  // equivocado (antes de que el IVR abra su Gather) y confundir el flujo.
  //   paso 0 → "5"  (primer DTMF al saludar)
  //   paso 1 → "2"  (menú: "para obtener o cambiar tu clave, marca 2")
  //   → questionnaire  (la tarjeta llega por classifyQuestion → "card")
  return {
    responses: ["5", "2"],
    ignoreInvalid: new Set<number>(),
  };
}

export interface BuildClaveParams {
  inputs: ClaveInputs;
  includeToken: boolean;
  /** Clave nueva de 6 dígitos a programar (ej: 240200). */
  newClave: string;
  /** Texto que la contestadora acaba de decir (SpeechResult de Twilio). */
  speechResult: string;
  /** URL base de los callbacks, ya con el token (`.../twiml?t=TOKEN`). */
  actionBaseUrl: string;
  /** Semilla estable por llamada (el token del callback). */
  seed: string;
  /** Estado leído de la base (null en el primer callback). */
  state: ClaveState | null;
}

export interface BuildClaveResult {
  xml: string;
  /** Estado a persistir. */
  state: ClaveState;
  /** Si en ESTE callback se completó la generación de la clave. */
  justSucceeded: boolean;
  /** Si la llamada se colgó (fin del flujo). */
  finished: boolean;
}

/**
 * Marca dígitos DTMF con una PAUSA PREVIA (`w` = 0.5s en Twilio) para que el
 * colector de tonos del IVR ya esté armado cuando lleguen los dígitos reales.
 *
 * Sin esa pausa el IVR pierde el primer tono o no recibe nada porque marcamos
 * justo al terminar el prompt (o mientras aún habla): eso producía "tu respuesta
 * no fue recibida" en el vencimiento y "la información no es correcta" en el CVV
 * (479 → 79) aunque los datos fueran correctos. La pausa no cambia la estrategia
 * adaptativa; solo asegura que el tono no se corte.
 *
 * El token usa 1 s de espera fija. El vencimiento y el CVV usan 1 s y uno más si
 * el IVR ya los rechazó una vez: son los dos datos que el banco vuelve a pedir
 * cuando no los captura, y con la pausa corta el reintento caía fuera del colector.
 */
function playDigits(
  response: InstanceType<typeof twilio.twiml.VoiceResponse>,
  digits: string,
  key: QuestionKey | "personal" = "personal",
  attempt = 0,
): void {
  const lead =
    key === "token"
      ? "ww"
      : key === "vencimiento" || key === "cvv"
        ? (attempt >= 1 ? "www" : "ww")
        : "w";
  response.play({ digits: `${lead}${digits}` });
}

/**
 * Señal de que el IVR YA leyó las opciones ("Para sí, marca 1. Para no, marca 2")
 * de una pregunta sí/no, es decir que terminó el prompt y está por abrir (o ya
 * abrió) el colector de tonos.
 *
 * Incluye "marca uno" / "marca dos" en español además de los dígitos "marca 1" /
 * "marca 2" porque la transcripción de Twilio usa palabras, no dígitos, para los
 * números que el IVR dicta. Sin esto, `heardOptions` nunca es `true` para esas
 * frases y el bot espera 3.5 s innecesarios → el tono llega fuera de la ventana
 * del colector del IVR → "tu respuesta no fue recibida".
 *
 * "para así" cubre el caso en que el ASR de Twilio transcribe "para sí" como
 * "para así" (error fonético frecuente).
 */
const OPTION_CUE =
  /marca\s*[12]\b|marca\s+(uno|dos)\b|para\s+no\b|para\s+(as[ií]|s[ií])\b/;

/**
 * Preguntas sí/no que llevan la coletilla "Para sí, marca 1. Para no, marca 2".
 * Si se contestan ANTES de esa coletilla (cuando la escucha adaptativa corta en
 * el signo de interrogación), el tono cae mientras el IVR sigue hablando y
 * responde "tu respuesta no fue recibida". `cuantasTarjetas` NO va aquí: es de
 * captura numérica y no tiene coletilla, así que se contesta de inmediato.
 */
const YESNO_KEYS = new Set<QuestionKey>([
  "tarjetasCredito",
  "otrasTarjetas",
  "compra",
  "otraCompra",
  "hipotecario",
  "automotriz",
  "banca",
]);

/**
 * Marca la respuesta de una pregunta de opción. Si es sí/no y en el SpeechResult
 * TODAVÍA no se oyó la coletilla de opciones, alarga la pausa previa (~3.5s) para
 * que el tono caiga DESPUÉS de que el IVR termine de leer "para sí/para no" y
 * abra el colector; si ya se oyó (o es captura numérica), usa la pausa corta.
 *
 * Si el IVR está repitiendo la pregunta porque no recibió el tono ("tu respuesta
 * no fue recibida", "intenta de nuevo"), el colector ya está abierto, así que se
 * usa la pausa corta aunque no se haya oído la coletilla.
 *
 * CASO ESPECIAL — otrasTarjetas:
 *   El IVR dice la pregunta y AMBAS opciones en la misma frase:
 *   "…si tienes otras tarjetas marca uno, si NO tienes otras tarjetas marca dos."
 *   La detección adaptativa corta a mitad del prompt (en "marca uno"). El Gather
 *   del IVR abre al INICIO del prompt, no al final. Con 5.5 s de pausa el DTMF
 *   llegaba ~11 s después de que empezó el prompt, cuando el Gather ya cerró →
 *   "respuesta no recibida". Reducido a 2 s: el DTMF cae mientras el IVR aún
 *   habla (o acaba de terminar) y el Gather sigue abierto.
 */
function playOptionDigits(
  response: InstanceType<typeof twilio.twiml.VoiceResponse>,
  digits: string,
  key: QuestionKey,
  speechResult: string,
): void {
  if (key === "otrasTarjetas") {
      response.play({ digits: `wwww${digits}` });
    return;
  }
  const heardOptions = OPTION_CUE.test((speechResult ?? "").toLowerCase());
  const isRetry = /no fue recibida|escuchar nuevamente|no es correcta|intenta de nuevo|inv[aá]lid/i.test(
    speechResult ?? "",
  );
  const waitTail = YESNO_KEYS.has(key) && !heardOptions && !isRetry;
  const lead = waitTail ? "wwwwwww" : "ww";
  response.play({ digits: `${lead}${digits}` });
}

/**
 * Genera el TwiML de UN callback del flujo de clave y el nuevo estado a guardar.
 * La ruta persiste `result.state` antes de responder.
 */
export function buildClaveTwiml(params: BuildClaveParams): BuildClaveResult {
  const { inputs, includeToken, newClave, speechResult, actionBaseUrl, seed } =
    params;
  const VoiceResponse = twilio.twiml.VoiceResponse;
  const response = new VoiceResponse();
  // Copia defensiva para no mutar el estado que viene de la base.
  const state: ClaveState = params.state
    ? { ...params.state, attempts: { ...params.state.attempts } }
    : initialClaveState();

  const finish = (succeeded: boolean, justSucceeded = false): BuildClaveResult => {
    response.hangup();
    state.phase = "done";
    state.succeeded = succeeded;
    if (!succeeded && !state.failReason) state.failReason = "ivr_hangup";
    // Guardar la última frase del IVR para mostrarla en la notificación de fallo.
    if (!succeeded && speechResult) {
      state.lastSpeech = speechResult.slice(0, 200);
    }
    return { xml: response.toString(), state, justSucceeded, finished: true };
  };
  const keepListening = (
    speechTimeout?: number | "auto",
  ): BuildClaveResult => {
    // En el cuestionario usamos un timeout numérico para que la escucha no corte
    // en el signo de interrogación de las preguntas sí/no, sino que capture la
    // coletilla completa ("Para sí, marca 1..."). El resto de fases usa el auto
    // adaptativo para no retrasar el flujo de saldo ni el prefijo.
    const timeout =
      speechTimeout ??
      (state.phase === "questionnaire" ? QUESTIONNAIRE_SPEECH_TIMEOUT : "auto");
    listenThen(response, actionBaseUrl, timeout);
    return { xml: response.toString(), state, justSucceeded: false, finished: false };
  };

  // GREETING: escuchar el saludo/menú antes de empezar el prefijo.
  if (state.phase === "greeting") {
    state.phase = "prefix";
    state.prefixStep = 0;
    return keepListening();
  }

  // Baile del token (paso 2 del flujo de clave):
  // Corre ANTES del check de transferencia para que las frases del baile
  // (p. ej. "no podemos continuar sin una respuesta válida… en un momento
  // serás atendido por uno de nuestros ejecutivos") no disparen el cuelgue.
  if (state.tokenDancing) {
    const danceKey = classifyQuestion(speechResult);
    // Salir del baile cuando el IVR pide el vencimiento.
    if (danceKey === "vencimiento") {
      state.tokenDancing = false;
      state.tokenDancingCount = 0;
      response.play({ digits: `ww${inputs.expiry}` });
      state.attempts["vencimiento"] = (state.attempts["vencimiento"] ?? 0) + 1;
      return keepListening();
    }
    // Cualquier otra pregunta clara (NIP, CVV, tarjeta) también cierra el baile.
    if (danceKey !== null && danceKey !== "token") {
      state.tokenDancing = false;
      state.tokenDancingCount = 0;
      // Cae al flujo normal de abajo.
    } else {
      // El IVR sigue pidiendo el token (o avisa que no recibió nada): hay que
      // seguir mandando tokens falsos. Antes se quedaba mudo y el IVR repetía
      // "para escuchar nuevamente marca uno" hasta transferir a un ejecutivo.
      // El IVR ya se rindio con el token: salir del baile SIN colgar y seguir
      // con el cuestionario (o con la clave, en el flujo de saldo).
      if (/no podemos continuar sin una respuesta/i.test(speechResult)) {
        state.tokenDancing = false;
        state.tokenDancingCount = 0;
        state.attempts["token"] = 2;
        return keepListening();
      }
      const danceCount = state.tokenDancingCount ?? 0;
      if (danceCount < MAX_TOKEN_DANCE) {
        // Siempre un solo "2": si el IVR repite el prompt es porque no lo
        // capturo, y se vuelve a contestar igual.
        response.play({ digits: "ww2" });
        state.tokenDancingCount = danceCount + 1;
        state.qcount += 1;
        return keepListening();
      }
      state.tokenDancing = false;
      state.tokenDancingCount = 0;
    }
  }

  // El IVR se rinde con el token y sigue explicando ("le recordamos que su clave
  // de acceso es la llave que le permite acceder a los servicios automatizados
  // del centro de contacto"). NO es una transferencia: si ya hubo un token en
  // esta llamada y viene la explicación, seguir escuchando hasta el menú de clave.
  // Si en cambio anuncia "su llamada será transferida" o nombra a un ejecutivo,
  // se deja caer al detector de transferencia de abajo.
  const tailTx = (speechResult ?? "").toLowerCase();
  if (
    (state.attempts["token"] ?? 0) >= 1 &&
    /le recordamos que su clave|es la llave que le permite|servicios automatizados del centro de contacto/i.test(tailTx) &&
    !/su llamada ser[aá]|ser[aá]s atendid|ejecutiv|asesor|operador|transferi/i.test(tailTx)
  ) {
    state.tokenDancing = false;
    state.tokenDancingCount = 0;
    state.attempts["token"] = 2;
    return keepListening();
  }

  // En cualquier punto (menos el menú inicial) la contestadora puede anunciar una
  // transferencia a un humano. El bot no puede hablar con una persona → colgar.
  // Se excluye el paso 0 del prefijo porque ahí la voz es el menú principal, que
  // suele listar la opción "para hablar con un ejecutivo…" sin ser transferencia.
  const isMainMenu = state.phase === "prefix" && state.prefixStep === 0;
  if (!isMainMenu && isTransferPhrase(speechResult)) {
    if (isServiceUnavailablePhrase(speechResult)) {
      state.failReason = "service_unavailable";
      state.failPhrase = speechResult.slice(0, 200).trim();
    } else {
      // Transferencia temprana: si aún no se intentó ningún dato personal
      // (fecha de nacimiento, NIP, CP, etc.) el rechazo fue por la tarjeta
      // o la clave de acceso, no por un combo de respuestas equivocado.
      // Marcar card_blocked para que handleStatus no lance más reintentos.
      const personalAttempted = [...PERSONAL_KEYS].some(
        k => (state.attempts[k] ?? 0) > 0,
      );
      if (!personalAttempted) {
        // Sin datos personales intentados → la tarjeta está completamente bloqueada.
        state.failReason = "card_blocked";
        state.failPhrase = speechResult.slice(0, 200).trim();
      } else {
        // Con datos personales ya enviados (NIP, fechaNac, etc.) → la tarjeta tiene
        // bloqueo de clave específicamente, no es un bloqueo general de la tarjeta.
        state.failReason = "clave_block";
        state.failPhrase = speechResult.slice(0, 200).trim();
      }
    }
    return finish(false);
  }

  // PREFIX: secuencia fija de tonos (menú + tarjeta).
  if (state.phase === "prefix") {
    const { responses, ignoreInvalid } = buildClavePrefix(inputs);
    const step = state.prefixStep;

    // Rechazo de un dato real (tarjeta/MMAA/CVV) → colgar. Excepto en los pasos
    // del baile del token, donde el rechazo es a propósito.
    if (!ignoreInvalid.has(step) && isInvalidSpeech(speechResult)) {
      state.failReason = "invalid_prefix_response";
      return finish(false);
    }

    if (step < 0 || step >= responses.length) {
      // Prefijo terminado (defensivo): pasar al cuestionario en este callback.
      state.phase = "questionnaire";
      return buildClaveTwiml({ ...params, state });
    }

    playDigits(response, responses[step]!);
    const next = step + 1;
    if (next < responses.length) {
      state.prefixStep = next;
    } else {
      // Enviado el último dato del prefijo → el próximo callback es cuestionario.
      state.phase = "questionnaire";
      state.prefixStep = next;
    }
    return keepListening();
  }

  // CONFIRM: reingresar la clave nueva para confirmarla y esperar la respuesta.
  // NO se cuelga aquí: el IVR puede aceptar o rechazar la clave incluso si los
  // dígitos son idénticos (p. ej. clave inválida por reglas de seguridad del banco).
  // La fase "verify" espera la confirmación real antes de declarar éxito.
  if (state.phase === "confirm") {
    playDigits(response, newClave);
    state.phase = "verify";
    return keepListening();
  }

  // VERIFY: esperar la respuesta del IVR después de reingresar la clave.
  // Solo "Tu clave fue creada exitosamente" (o variantes) es éxito real.
  // Cualquier otro resultado → fallo.
  if (state.phase === "verify") {
    if (isClaveCreatedPhrase(speechResult)) {
      return finish(true, true);
    }
    // La clave ya estaba asignada: marcar razón especial para que handleStatus
    // no lance reintentos sino que vaya directo al saldo.
    if (isSameClavePhrase(speechResult)) {
      state.failReason = "clave_already_set";
    }
    // El IVR rechazó la clave → fallo (ya no hay más intentos en esta llamada).
    if (!state.failReason) state.failReason = "verification_failed";
    return finish(false);
  }

  // DONE (defensivo): no debería recibir más callbacks.
  if (state.phase === "done") {
    return finish(state.succeeded);
  }

  // QUESTIONNAIRE.
  state.qcount += 1;
  if (state.qcount > MAX_QUESTION_CALLBACKS) {
    state.failReason = "questionnaire_limit";
    return finish(false);
  }

  // El IVR puede reportar "servicio no disponible" en medio del cuestionario
  // sin anunciar transferencia. Detectarlo aquí (además del guard de arriba
  // que solo lo captura cuando va acompañado de "transferida") para colgar de
  // inmediato y avisar al usuario que no reintente — no es un problema de datos.
  if (isServiceUnavailablePhrase(speechResult)) {
    state.failReason = "service_unavailable";
    state.failPhrase = speechResult.slice(0, 200).trim();
    return finish(false);
  }

  // La tarjeta no puede procesarse por el IVR automático: el banco dirige al
  // usuario a un ejecutivo ("¿Deseas que te comuniquemos?") o a llamar a la
  // línea directa con un verbo directivo ("llame/comuníquese a la línea directa").
  // IMPORTANTE — NO usar "línea directa" solo: el IVR también anuncia números de
  // atención en menús informativos ("para servicios de tu cuenta, marca a línea
  // directa desde Monterrey 8181-569640…") y ese caso NO es un bloqueo de tarjeta.
  // Se requiere un verbo de acción (llame/comuníquese/comunícate) antes de la frase.
  if (
    /deseas\s+que\s+te\s+comunique|para\s+comunicarte\s+con\s+un\s+(ejecutivo|asesor)|(llam[ae]|comuni[cq]\w+)\s+.{0,25}l[ií]nea\s+directa/i.test(
      speechResult,
    )
  ) {
    state.failReason = "card_blocked";
    return finish(false);
  }

  // ¿Llegó al paso de definir la clave nueva? Marcar 2, pausa 2 s, y enviar la
  // clave. El IVR pide confirmarla → fase confirm.
  if (isSuccessPhrase(speechResult)) {
    // "2" activa el ingreso de la clave; wwww = 2 s de pausa antes del PIN.
    response.play({ digits: `2wwww${newClave}` });
    state.phase = "confirm";
    return keepListening();
  }

  // Si el IVR regresó al menú principal de clave en el cuestionario (p. ej.
  // los dígitos de la tarjeta llegaron tarde y el IVR no los recibió, o la
  // tarjeta fue rechazada), re-navegar enviando "1" con 4 s de pausa para que
  // el menú termine de leerse antes de que caiga el tono.
  // Si ya se intentó la tarjeta dos veces sin éxito → colgar.
  const sr = (speechResult ?? "").toLowerCase();
  if (
    /obtener.*clave|cambiar.*clave/.test(sr) &&
    /marca\s*(1|uno)\b/.test(sr)
  ) {
    if ((state.attempts["card"] ?? 0) >= 2) {
      state.failReason = "question_attempts_exhausted";
      return finish(false);
    }
    response.play({ digits: "wwwwwwww1" }); // 8w = 4s
    return keepListening();
  }

  const key = classifyQuestion(speechResult);
  if (key === null) {
    // Ruido, silencio o mensaje de transición → seguir escuchando.
    return keepListening();
  }

  // Reto de token celular (aparece de forma intermitente):
  //   1. IVR: "…token…" → bot manda "2"
  //   2. IVR responde → bot manda un token falso de 6 dígitos
  //   3. IVR sigue pidiendo → bot sigue mandando tokens (tope MAX_TOKEN_DANCE)
  //   4. IVR pide vencimiento ("año") → sale del baile y envía MMAA
  //   5. IVR pide otra cosa → sale del baile y se responde normal
  if (key === "token") {
    // Solo arrancar en el prompt real del token (no en menciones sueltas).
    if (!/capturar|generar|celular|dispositivo/.test(speechResult.toLowerCase())) {
      return keepListening();
    }
    // Después de un baile del token (exitoso o forzado por escape automático)
    // no volver a entrar: si el IVR sigue mencionando "token" es porque necesita
    // un código real que el bot no puede generar. Ignorar y esperar la siguiente
    // pregunta del IVR.
    if ((state.attempts["token"] ?? 0) >= 1) {
      return keepListening();
    }
    playDigits(response, "2", "token");
    state.tokenDancing = true;
    state.tokenDancingCount = 0;
    state.attempts["token"] = 1;
    return keepListening();
  }

  // Tarjeta, vencimiento (MMAA) y CVV: datos reales de la tarjeta. Se responden
  // cuando el IVR los pide, en el orden que sea (así el reto de token no los
  // desincroniza). La re-solicitud de la tarjeta cae aquí en vez de confundirse
  // con "¿tienes tarjetas de crédito?".
  if (key === "card" || key === "vencimiento" || key === "cvv") {
    const n = state.attempts[key] ?? 0;
    if (n >= 3) {
      state.failReason = key === "card"
        ? "card_invalid"
        : "question_attempts_exhausted";
      return finish(false);
    }
    const digits =
      key === "card"
        ? inputs.card
        : key === "vencimiento"
          ? inputs.expiry
          : inputs.cvv;
    if (key === "card") {
      // Primer envío: 3 s para que el IVR abra su colector tras el prompt.
      // Reintento: el IVR ya está repitiendo con el colector abierto, así que
      // 3 s caen tarde y se comen dígitos → "número de cuenta inválido".
      response.play({ digits: `${n > 0 ? "wwww" : "wwwwww"}${digits}` });
    } else {
      playDigits(response, digits, key, n);
    }
    state.attempts[key] = n + 1;
    return keepListening();
  }

  if (PERSONAL_KEYS.has(key)) {
    const attempted = state.attempts[key] ?? 0;
    // El bot de origen reintentaba el mismo valor hasta dos veces antes de
    // abandonar la llamada.
    if (attempted < 2) {
      playDigits(response, personalValue(key, inputs), key, attempted);
      state.attempts[key] = attempted + 1;
    } else {
      state.failReason = "question_attempts_exhausted";
      return finish(false);
    }
    return keepListening();
  }

  // Pregunta de opción: máximo 2 intentos por llamada.
  // Ambos intentos usan el mismo valor; una repetición indica que el IVR no
  // capturó el DTMF a tiempo. La respuesta cambia solo en una llamada nueva.
  // Si el IVR rechaza el 2do intento → colgar de inmediato y dejar que
  // handleStatus inicie la próxima llamada con la siguiente combinación.
  const attempt = state.attempts[key] ?? 0;
      const tailCue =
        key === "fechaNac" ? /\ba[nñ]o\b/i
        : key === "cp" ? /postal/i
        : key === "telefono" ? /tel[eé]fono/i
        : key === "nip" ? /\bnip\b/i
        : undefined;
      if (tailCue && attempt === 0 && speechResult.length < 70 && !tailCue.test(sr)) {
        return keepListening();
      }

  // Eco de confirmación de otrasTarjetas: tras recibir el DTMF el IVR repite la
  // opción elegida con una frase muy corta, ej. "otras tarjetas marca dos" (24
  // chars) o "No tienes otras tarjetas marca dos" (35 chars). El clasificador la
  // detecta como nueva pregunta, pero NO lo es.
  //
  // EXCEPCIÓN: la segunda parte del prompt del IVR dice "Si no tienes otras
  // tarjetas marca dos." — también es corta y contiene "marca dos", pero ES una
  // instrucción real a la que hay que responder. Se distingue del eco porque
  // contiene "si (no) tienes" (condicional del prompt), que el eco de
  // confirmación nunca usa.
  if (
    key === "otrasTarjetas" &&
    attempt > 0 &&
    speechResult.length < 50 &&
    /marca\s+(uno|dos|\d)\b/i.test(speechResult) &&
    !/\bsi\s+(no\s+)?tienes\b/i.test(speechResult)
  ) {
    return keepListening();
  }

  // Eco / frase de transición de banca: igual que otrasTarjetas, el IVR puede
  // confirmar la respuesta con una frase que aún contiene "banca" antes de
  // pasar a la siguiente pregunta, ej. "No tienes banca en línea. Por favor,
  // ¿cuántas tarjetas de crédito tienes?". Sin detección de eco esto clasifica
  // como nueva pregunta de banca → attempt 2 → finish(false) innecesario.
  // Guardia: si ya respondimos banca y la frase NO tiene la coletilla de
  // opciones ("para sí / para no"), es eco o transición → seguir escuchando.
  if (
    key === "banca" &&
    attempt > 0 &&
    !OPTION_CUE.test(speechResult.toLowerCase())
  ) {
    return keepListening();
  }

  if (attempt >= 2) {
    state.failReason = "question_attempts_exhausted";
    return finish(false);
  }
  // El IVR puede meter dos preguntas si/no en el mismo bloque (compra y
  // automotriz). Hay que contestar ambas, en orden, con el valor del combo.
  const hasCompra = /compra|consumo/.test(sr);
  const hasAuto = /automotriz/.test(sr);
  if (hasCompra && hasAuto) {
    const compraVal = state.combo?.["compra"] ?? OPTION_ANSWERS.compra[0];
    const autoVal = state.combo?.["automotriz"] ?? OPTION_ANSWERS.automotriz[0];
    response.play({ digits: `ww${compraVal}ww${autoVal}` });
    state.attempts["compra"] = (state.attempts["compra"] ?? 0) + 1;
    state.attempts["automotriz"] = (state.attempts["automotriz"] ?? 0) + 1;
    return keepListening();
  }

  const pair = OPTION_ANSWERS[key as keyof typeof OPTION_ANSWERS];
  // Si hay un combo fijo para esta llamada, usar ese valor siempre.
  // Los reintentos automáticos cambian la combinación entre llamadas, nunca
  // entre repeticiones de una pregunta dentro de la misma llamada.
  const value =
    key === "banca"
      ? bancaValue(includeToken, attempt)
      : (state.combo?.[key] ?? (pair[attempt % 2] ?? pair[1]));
  playOptionDigits(response, value, key, speechResult);
  state.attempts[key] = attempt + 1;
  return keepListening();
}