typescript
import { createHash } from "node:crypto";
import twilio from "twilio";

/**
 * Parámetros de la escucha adaptativa. La llamada NO usa tiempos fijos: en cada
 * paso espera con reconocimiento de voz a que la contestadora TERMINE de hablar
 * y recién entonces envía la respuesta (tonos DTMF). Ajustá estos valores para
 * afinar la escucha.
 */
export const LISTEN = {
 /** Idioma del reconocimiento de voz (mejora la detección del IVR en español). */
 language: "es-MX",
 /**
 * Fin de la escucha tras una pausa del que habla. "auto" corta cuando la
 * contestadora deja de hablar, que es justo lo que queremos.
 */
 speechTimeout: "auto" as const,
 /**
 * Segundos máximos de silencio inicial antes de avanzar igual (respaldo). Una
 * llamada real mostró que 12s no bastan tras capturar la tarjeta: el IVR
 * tarda en validarla y recién después dice "tu respuesta no fue recibida" (o
 * pide el siguiente dato); con 12s el noinput se disparaba ANTES de esa voz,
 * y el sistema avanzaba a ciegas mandando el dato equivocado (p. ej. la clave
 * de acceso metida donde el IVR todavía esperaba la tarjeta).
 */
 timeout: 20,
 /** Pausa (s) entre tonos que se envían juntos en una misma respuesta. */
 gapBetweenDigits: 2,
 /**
 * Tiempo (s) que se deja la línea abierta al final para que la contestadora
 * dicte el saldo. La llamada se graba entera (record:true) y luego se recorta
 * solo el tramo del saldo, así que este margen solo evita colgar antes de
 * tiempo.
 */
 finalCapture: 20,
} as const;

export interface StepTwimlParams {
 /** Extensión / número que se marca (después de presionar 3, si aplica). */
 extension: string;
 /**
 * Si la contestadora pide token. En ese caso el flujo es: marcar 2, meter un
 * número al azar dos veces (la contestadora los rechaza) y, tras oír "no
 * podemos continuar sin una respuesta válida", capturar la clave de acceso.
 */
 includeToken: boolean;
 /** Clave de acceso del IVR (ej: 240200). */
 accessCode: string;
 /**
 * Índice del paso a ejecutar. El paso 0 (el "3" del menú) se manda YA, sin
 * escuchar nada antes — confirmado en una llamada real que el colector de
 * tonos del menú principal está armado desde que conecta la llamada.
 */
 step: number;
 /** Texto que la contestadora acaba de decir (SpeechResult de Twilio). */
 speechResult: string;
 /** URL base de los callbacks, ya con el token (`.../twiml?t=TOKEN`). */
 actionBaseUrl: string;
 /**
 * Semilla estable por llamada (el token del callback) para generar los
 * números al azar del token de forma determinista entre reintentos.
 */
 seed: string;
 /**
 * Override del `speechTimeout` de TODAS las escuchas de este flujo. `auto`
 * corta en la primera pausa (bueno para prompts de una sola frase); un
 * número de segundos espera ese silencio antes de cortar (necesario cuando
 * el prompt es un monólogo largo con varias pausas cortas entre frases,
 * p. ej. el saludo de Banorte que lee las 8 opciones del menú principal:
 * con "auto" la escucha corta justo después de "Buenos días." y nunca oye
 * las opciones).
 */
 speechTimeout?: number | "auto";
}

/** Cantidad de dígitos del número al azar que se marca como "token" falso. */
export const RANDOM_TOKEN_LENGTH = 6;

/**
 * Genera un número de `n` dígitos DETERMINISTA a partir de una semilla y un
 * índice. Se usa una semilla estable por llamada (el token del callback) para
 * que, si Twilio reintenta el mismo callback, el paso emita SIEMPRE los mismos
 * dígitos; a la vez cada llamada usa números distintos.
 */
export function seededDigits(seed: string, index: number, n: number): string {
 const hash = createHash("sha256").update(`${seed}:${index}`).digest();
 let s = "";
 for (let i = 0; i < n; i++) s += (hash[i % hash.length]! % 10).toString();
 return s;
}

/**
 * Devuelve la lista ORDENADA de respuestas (tonos) a enviar. El orden es el
 * pedido por el usuario:
 *
 *   sin token: 5 → 2 → número → clave de acceso → 1,1
 *   con token: 5 → 2 → número → 2 → [azar] → [azar] → clave de acceso → 1,1
 *   ss: 2 → número → clave de acceso → 1,1
 *
 * En el flujo con token se marca 2 y luego un número al azar dos veces; la
 * contestadora los rechaza y dice "no podemos continuar sin una respuesta válida",
 * y recién entonces se envía la clave de acceso.
 *
 * La mayoría de las respuestas esperan a que la contestadora termine de
 * hablar antes de enviarse (ver `buildStepTwiml`/`listenThen`). Dos son
 * EXCEPCIÓN, confirmada por el usuario en una llamada real: el "5" inicial se
 * manda apenas conecta la llamada, sin esperar a que termine el saludo (el
 * colector de tonos del menú ya está armado desde el arranque); y los dos "1"
 * finales se mandan juntos, sin esperar entre uno y otro, apenas la
 * contestadora confirma la clave de acceso. Por eso van como UN solo paso
 * `["1", "1"]` — la pausa fija entre tonos (`gapBetweenDigits`) alcanza, no
 * hace falta un ciclo de escucha completo entre ambos.
 */
export function buildResponses(
 extension: string,
 accessCode: string,
 includeToken: boolean,
 seed: string,
 prefix: string[] = ["5", "2"], // <-- MODIFICADO: Prefijo configurable por defecto ["5", "2"]
): string[][] {
 const responses: string[][] = [];
 
 // Agregamos el prefijo (ej: ["5", "2"] para saldo, o ["2"] para ss)
 if (prefix.length > 0) {
   responses.push(prefix);
 } else {
   // Fallback por si viene vacío o undefined, aunque debería ser raro
   responses.push(["5"]);
 }

 responses.push([extension]);
 
 if (includeToken) {
 // Marcar 2 y meter un número al azar dos veces (se rechazan a propósito).
 // Los dígitos son deterministas por llamada (semilla + índice del paso).
 // Nota: El índice 2 y 3 ahora corresponden a los dígitos del token dentro del flujo con token.
 // Como agregamos el prefijo, los índices relativos cambian, pero la lógica de generación se mantiene.
 responses.push(["2"]);
 responses.push([seededDigits(seed, 3, RANDOM_TOKEN_LENGTH)]);
 responses.push([seededDigits(seed, 4, RANDOM_TOKEN_LENGTH)]);
 }
 responses.push([accessCode]);
 responses.push(["1", "1"]);
 return responses;
}

/**
 * ¿El paso actual forma parte del "baile" del token (los dos números al azar y
 * la clave que se envía tras el rechazo)? Durante esos pasos la contestadora
 * dirá que el token es inválido A PROPÓSITO, así que NO hay que colgar: hay que
 * seguir hasta que diga "no podemos continuar sin una respuesta válida" y recién
 * ahí capturar la clave de acceso.
 *
 * Layout con token (prefijo ["5","2"]): [0]=5 [1]=2 [2]=número [3]=2 [4]=azar [5]=azar [6]=clave …
 * Layout sin token (prefijo ["5","2"]): [0]=5 [1]=2 [2]=número [3]=clave [4]=1,1
 * Layout ss (prefijo ["2"]): [0]=2 [1]=número [2]=clave [3]=1,1
 */
export function isTokenRetryStep(step: number, includeToken: boolean): boolean {
 // Si incluye token, los pasos del baile son los índices 3, 4 y 5 en el nuevo layout
 // (porque 0 y 1 son el prefijo, 2 es la extensión, y 3 es el "2" fijo del token)
 return includeToken && step >= 3 && step <= 5;
}

/**
 * Índice del paso que manda la clave de acceso, según el layout de
 * `buildResponses` (el penúltimo elemento siempre, justo antes de `["1","1"]`).
 * Se usa para saber, sin reconstruir toda la lista de respuestas, en qué paso
 * hay que intervenir con un código real pedido por Telegram en vez de la clave
 * de acceso estática (`config.ivrAccessCode`).
 */
export function accessCodeStepIndex(includeToken: boolean): number {
 // Con prefijo de 2 dígitos, la clave está 2 pasos más adelante
 return includeToken ? 6 : 3;
}

/** ¿La contestadora dijo que el dato es inválido? (con o sin acento). */
export function isInvalidSpeech(speechResult: string): boolean {
 return /inv[aá]lid/i.test(speechResult ?? "");
}

/**
 * ¿La contestadora no recibió la respuesta numérica? Detecta frases como
 * "tu respuesta no fue recibida" o "no se recibió una respuesta".
 */
export function isUnreceivedSpeech(speechResult: string): boolean {
 return /no\s+(?:fue\s+)?recibid|no\s+se\s+recibió/i.test(speechResult ?? "");
}

/**
 * ¿El `SpeechResult` es SOLO el saludo ("Buenas noches.", "Buenos días.",
 * o un fragmento como "noche"/"noches"/"tarde"/"tardes"/"día"/"días"), sin
 * nada más? Confirmado en una llamada real: el reconocimiento de voz a veces
 * corta la escucha justo tras el saludo (antes de que el IVR diga "Captura tu
 * número de cuenta...") incluso con el `speechTimeout` numérico — el corte por
 * pausa de la voz no es un timer exacto, así que no hay forma de "esperar más"
 * ajustando solo un número de segundos. Si se confunde este fragmento con "el
 * IVR ya terminó de hablar" y se manda la tarjeta, los tonos llegan mientras el
 * colector de dígitos del IVR todavía no está armado para el número de cuenta
 * (o se mezclan con los del "3" del menú) y responde "número de cuenta
 * inválido" con datos que en realidad eran correctos.
 */
export function isGreetingFragment(speechResult: string): boolean {
 return /^\s*(?:buenos?\s+|buenas\s+)?(?:d[ií]as?|tardes?|noches?)\.?\s*$/i.test(
 speechResult ?? "",
 );
}

/**
 * Agrega una escucha (Gather de voz) + respaldo (Redirect) por si hay silencio.
 *
 * `speechTimeout` puede ser `auto` (cortar en la primera pausa, para captura
 * numérica) o un número de segundos (esperar N segundos de silencio después de
 * la voz). El modo numérico se usa en las preguntas sí/no del flujo clave para
 * que la escucha NO corte en el signo de interrogación, sino que capture la
 * coletilla "Para sí, marca 1. Para no, marca 2." y el callback llegue cuando
 * el IVR ya está listo para recibir tonos.
 */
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
 // Gather solo llama a `action` si detecta voz; si hay silencio, este Redirect
 // hace avanzar la llamada igual (best-effort).
 response.redirect({ method: "POST" }, `${actionUrl}&noinput=1`);
}

/**
 * Genera el TwiML de UN paso de la llamada adaptativa.
 *
 * - El paso 0 (llamada recién conectada) manda el prefijo (ej: "5", "2") del menú de inmediato,
 * sin escuchar nada antes.
 * - Si la contestadora dijo "inválido" (típicamente tras el número) → colgar.
 * - En otro caso: enviar los tonos de este paso y, o bien escuchar el siguiente
 * mensaje, o (si fue el último) dejar la línea abierta para grabar y colgar.
 */
export function buildStepTwiml({
 extension,
 includeToken,
 accessCode,
 step,
 speechResult,
 actionBaseUrl,
 seed,
 speechTimeout,
}: StepTwimlParams): string {
 const VoiceResponse = twilio.twiml.VoiceResponse;
 const response = new VoiceResponse();
 // Usamos un prefijo estándar ["5", "2"] para la mayoría de los casos
 const responses = buildResponses(extension, accessCode, includeToken, seed);

 // Si dijo que el número (u otro dato) es inválido, colgar. EXCEPCIÓN: durante
 // el baile del token la contestadora rechaza los números al azar a propósito,
 // así que ahí NO se cuelga (se sigue hasta meter la clave de acceso).
 if (
 !isTokenRetryStep(step, includeToken) &&
 isInvalidSpeech(speechResult)
 ) {
 response.hangup();
 return response.toString();
 }

 // Paso fuera de rango: colgar por seguridad.
 if (step < 0 || step >= responses.length) {
 response.hangup();
 return response.toString();
 }

 // Enviar los tonos de este paso. Para datos largos (tarjeta, clave, random)
 // se antepone una pausa DTMF "ww" (1s) para que el colector de tonos del IVR
 // ya esté armado cuando lleguen los dígitos reales — igual que en el flujo de
 // clave (`clave.ts`'s `playDigits`), donde una pausa de solo "w" (0.5s)
 // hacía perder el primer tono o no recibir nada ("tu respuesta no fue
 // recibida"). Entre tonos sueltos dentro del mismo paso se deja la pausa fija.
 const plays = responses[step]!;
 plays.forEach((digits, i) => {
 if (i > 0) response.pause({ length: LISTEN.gapBetweenDigits });
 const withLeadPause = digits.length > 1 ? `ww${digits}` : digits;
 response.play({ digits: withLeadPause });
 });

 const next = step + 1;
 if (next < responses.length) {
 // Escuchar el siguiente mensaje antes de la próxima respuesta.
 listenThen(response, `${actionBaseUrl}&step=${next}`, speechTimeout);
 } else {
 // Última respuesta enviada: dejar la línea abierta para que la contestadora
 // dicte el saldo (se graba toda la llamada con record:true) y colgar. Del
 // audio completo se recorta después solo el tramo del saldo.
 response.pause({ length: LISTEN.finalCapture });
 response.hangup();
 }

 return response.toString();
}

/**
 * Vuelve a escuchar el MISMO paso, sin mandar ningún tono. Se usa cuando el
 * `SpeechResult` recibido es un fragmento reconocido a medias (ver
 * `isGreetingFragment`) y hay que seguir esperando a que la contestadora
 * termine de hablar antes de responder — a diferencia de `buildStepTwiml`,
 * que siempre envía los tonos del paso y avanza al siguiente.
 */
export function buildRelistenTwiml(
 actionUrl: string,
 speechTimeout?: number | "auto",
): string {
 const VoiceResponse = twilio.twiml.VoiceResponse;
 const response = new VoiceResponse();
 listenThen(response, actionUrl, speechTimeout);
 return response.toString();
}

/**
 * Deja la llamada en espera (pausa corta) y se re-invoca a sí misma en bucle,
 * sin mandar ningún tono ni escuchar voz. Se usa cuando el flujo de saldo
 * necesita un código real de token celular que todavía no llegó por Telegram:
 * la contestadora no tiene nada que reaccionar (no le mandamos nada), así que
 * no tiene sentido abrir un `Gather` — solo hace falta que la llamada no
 * cuelgue mientras se espera. Cada vuelta del bucle (marcada por el query
 * param que lleve `actionUrl`) le da a `handleTwiml` la chance de revisar si
 * ya llegó el código.
 */
export function buildHoldTwiml(actionUrl: string, pauseSeconds = 5): string {
 const VoiceResponse = twilio.twiml.VoiceResponse;
 const response = new VoiceResponse();
 response.pause({ length: pauseSeconds });
 response.redirect({ method: "POST" }, actionUrl);
 return response.toString();
}

/** Convierte el query param `step` en índice; `null` si falta o es inválido. */
export function parseStep(raw: unknown): number | null {
 if (raw === undefined || raw === null || raw === "") return null;
 const n = Number(Array.isArray(raw) ? raw[0] : raw);
 return Number.isInteger(n) && n >= 0 ? n : null;
}