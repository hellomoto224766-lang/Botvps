import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { logger } from "../lib/logger";

const run = promisify(execFile);

/** Límites para las invocaciones de ffmpeg (evitan colgarse o agotar memoria). */
const FFMPEG_OPTS = { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 } as const;

/** Corta el texto en la primera señal de ruido del menú IVR. */
function trimIvrNoise(text: string): string {
  const idx =
    /para escuchar nuevamente|marca\s+(?:uno|dos|tres|nueve|asterisco|\d)|tu respuesta no fue|para contestar|para regresar al men/i.exec(
      text,
    )?.index ?? text.length;
  return text.slice(0, idx).trim();
}

/** Inserta separador de miles con coma: 461854 → "461,854". */
function addThousandsSep(n: number): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Extrae la cantidad monetaria de una frase "es de X pesos y Y centavos".
 *
 * Maneja dos formatos que produce el speech-recognition de Banorte:
 *   • Punto como separador de miles español: "18.000 900 32 pesos"
 *     → solo toma el primer token "18.000" → $18,000
 *   • Número partido por espacios: "46 1854 pesos"
 *     → une todos los tokens → $461,854
 */
  const units: Record<string, number> = {
    cero: 0, un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5,
    seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12,
    trece: 13, catorce: 14, quince: 15, dieciseis: 16, dieciséis: 16,
    diecisiete: 17, dieciocho: 18, diecinueve: 19, veinte: 20,
    treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70,
    ochenta: 80, noventa: 90, cien: 100, ciento: 100, doscientos: 200,
    trescientos: 300, cuatrocientos: 400, quinientos: 500, seiscientos: 600,
    setecientos: 700, ochocientos: 800, novecientos: 900,
  };
  const parseWords = (value: string): number | null => {
    if (/^\d+$/.test(value.trim())) return Number(value.trim());
    let total = 0, group = 0;
    for (const word of value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/\s+/)) {
      if (word === "y" || word === "con") continue;
      if (word === "mil") { total += (group || 1) * 1000; group = 0; continue; }
      const n = units[word];
      if (n === undefined) return null;
      group += n;
    }
    return total + group;
  };

export function extractAmount(phrase: string): string | null {
  const m =
    /es\s+(?:de\s+)?([\d][\d\s.,]*(?:\s*mil\s+[\d\s.,]*)?)\s*pesos(?:\s+y\s*([\d\s]+?)\s*centavos)?/i.exec(phrase)
    ??
    /es\s+de\s+([\d\s.,]+?)\s*pesos(?:\s+y\s+([\d\s]+?)\s*centavos)?/i.exec(
      phrase,
    );
  if (!m) {
    const words = /(?:saldo(?:\s+disponible)?\s+es\s+de)\s+(.+?)\s+pesos(?:\s+(?:con|y)\s+(.+?)\s+centavos)?/i.exec(phrase);
    if (!words) return null;
    const pesos = parseWords(words[1]!);
    if (pesos === null) return null;
    const cents = words[2] ? parseWords(words[2]) : null;
    return "$" + addThousandsSep(pesos) + (cents === null ? "" : "." + String(cents).padStart(2, "0"));
  }

  // Normaliza el numero: separador de miles con coma o punto y decimales
  // opcionales. "1,078.10" -> 1078 y 10 centavos; "145.158" -> 145158.
  const raw = (m[1] ?? "").trim().replace(/\s+/g, "");
  // Cifra dictada en palabras ("100 mil 23 pesos"): la resuelve el parser
  // de palabras, que ya suma despues de "mil".
  if (/[a-zñ]/i.test(raw)) {
    const enPalabras = parseWords((m[1] ?? "").trim());
    if (enPalabras === null) return null;
    const centsPalabras =
      m[2]?.replace(/\D/g, "").slice(0, 2) ??
      /(\d{1,2})\s*centavos/i.exec(phrase)?.[1] ??
      "";
    return centsPalabras
      ? `$${addThousandsSep(enPalabras)}.${centsPalabras}`
      : `$${addThousandsSep(enPalabras)}`;
  }
  const decimalMatch = /[.,](\d{1,2})$/.exec(raw);
  let intPart = raw;
  let centsFromNumber = "";
  if (decimalMatch && !/^\d{1,3}([.,]\d{3})+$/.test(raw)) {
    intPart = raw.slice(0, decimalMatch.index);
    centsFromNumber = decimalMatch[1]!;
  }
  const pesoInt = parseInt(intPart.replace(/[.,]/g, ""), 10);
  if (isNaN(pesoInt)) return null;

  const centsFromPhrase = /(\d{1,2})\s*centavos/i.exec(phrase)?.[1];
  const rawCents = m[2]?.trim().replace(/\s+/g, "") ?? centsFromNumber ?? centsFromPhrase ?? "";
  const cents = rawCents.slice(0, 2);

  return cents ? "$" + addThousandsSep(pesoInt) + "." + cents : "$" + addThousandsSep(pesoInt);
}

/**
 * Extrae el número de clave telefónica que el IVR anuncia tras el saldo.
 * El IVR dice "tu clave telefónica es 240200" (o con números hablados).
 * Devuelve solo los dígitos, o "" si no se encuentra la frase.
 */
export function extractClaveTelefonica(full: string): string {
  const match = /\bclave\s+telef[oó]nica\s+es\s+([\d\s]{4,20})/i.exec(full ?? "");
  if (!match) return "";
  return match[1].replace(/\s+/g, "").slice(0, 12);
}

/**
 * Formatea el texto raw del saldo (capturado por speech recognition) en un
 * mensaje limpio para Telegram, sin el ruido del menú IVR.
 *
 * @param raw        Transcripción completa del IVR.
 * @param cardPrefix Prefijo con los datos de la tarjeta, e.g. "5264…/12/26/343".
 *                   Si se omite, el mensaje no incluye identificador de tarjeta.
 *
 * Ejemplo de salida:
 *   5264246813711172/12/26/343 💰tu saldo es $5,787.89
 *   📞Tu clave telefónica es 240200
 */
export interface BalanceMetadata {
  name?: string;
  rfc?: string;
  age?: string;
  createdAt?: Date;
  person?: {
    curp: string;
    birthDate?: string;
    age?: number;
    address?: string;
    postalCode?: string;
  };
}

function formatMexicoTimestamp(date: Date): string {
  const parts = new Intl.DateTimeFormat("es-MX", {
    timeZone: "America/Mexico_City",
    hour: "numeric",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
    hour12: true,
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? "";
  return `${get("hour")}:${get("minute")}${get("dayPeriod").toLowerCase()} ${get("day")}/${get("month")}/${get("year")}`;
}

export function formatBalanceMessage(raw: string, cardPrefix?: string, metadata?: BalanceMetadata): string {
  const mainSection = trimIvrNoise(extractBalanceText(raw) || raw);
  const retainedSection = trimIvrNoise(extractRetainedBalanceText(raw));
  const claveNum = extractClaveTelefonica(raw);

  const mainAmount = extractAmount(mainSection);
  const retainedAmount = retainedSection ? extractAmount(retainedSection) : null;

  if (!mainAmount) return mainSection || (raw ?? "").trim();

  if (metadata) {
    const lines: string[] = [];
    if (cardPrefix) lines.push(`💳 ${cardPrefix.replace(/\//g, "|")}`);
    if (metadata.name) lines.push(`👤${metadata.name.replace(/[*_`\[\]]/g, "")}`);
    if (metadata.age) lines.push(`🎂EDAD: ${Number(metadata.age)} años`);
    lines.push(`💰${mainAmount}`);
    if (metadata.rfc) lines.push(`RFC: ${metadata.rfc.replace(/[*_`\[\]]/g, "")}`);
    if (metadata.person) {
      lines.push(`CURP: ${metadata.person.curp.replace(/[*_`\[\]]/g, "")}`);
      if (metadata.person.birthDate) {
        const age = metadata.person.age === undefined ? "" : ` · ${metadata.person.age} años`;
        lines.push(`📅FECHA DE NACIMIENTO: ${metadata.person.birthDate}${age}`);
      } else if (metadata.person.age !== undefined) {
        lines.push(`🎂EDAD REGISTRADA: ${metadata.person.age} años`);
      }
      if (metadata.person.address) {
        lines.push(`🏠DOMICILIO: ${metadata.person.address.replace(/[*_`\[\]]/g, "")}`);
      }
      if (metadata.person.postalCode) {
        lines.push(`C.P.: ${metadata.person.postalCode.replace(/[*_`\[\]]/g, "")}`);
      }
    }
    if (retainedAmount) lines.push(`🔒${retainedAmount}`);
    if (metadata.createdAt) {
      lines.push(`🕑Fecha y hora de consulta: ${formatMexicoTimestamp(metadata.createdAt)}`);
    }
    return lines.join("\n");
  }

  const prefix = cardPrefix ? `${cardPrefix} ` : "";
  let msg = `${prefix}💰tu saldo es ${mainAmount}`;
  if (claveNum) msg += `\n📞Tu clave telefónica es ${claveNum}`;
  if (retainedAmount) msg += `\n🔒 Saldo retenido ${retainedAmount}`;
  return msg;
}

/**
 * De la transcripción completa de la llamada, devuelve SOLO el tramo del saldo
 * disponible, sin el saldo retenido.
 *
 * El IVR de Banorte dicta el saldo con la frase "Tu saldo ..." (a diferencia
 * del menú, que dice "el saldo de tu cuenta" o "los saldos, movimientos...").
 * Cortamos desde la primera aparición de "tu saldo" hasta justo antes de que
 * diga "tu saldo retenido", para que el resultado solo contenga el saldo
 * disponible. Si no se encuentra, devuelve "" para que el llamador use la
 * transcripción completa como respaldo.
 */
export function extractBalanceText(full: string): string {
  const text = (full ?? "").trim();
  if (!text) return "";
  const match = /\b(?:tu|su)\s+saldo\b/i.exec(text);
  if (!match) return "";
  const start = match.index;
  const tail = text.slice(start);
  const retained = /\b(?:tu|su)\s+saldo\s+retenido\b/i.exec(tail);
  const end = retained ? retained.index : tail.length;
  return tail.slice(0, end).trim();
}

/**
 * Extrae el tramo del saldo retenido, si existe. Devuelve "" si no aparece.
 */
export function extractRetainedBalanceText(full: string): string {
  const text = (full ?? "").trim();
  if (!text) return "";
  const match = /\btu\s+saldo\s+retenido\b/i.exec(text);
  if (!match) return "";
  return text.slice(match.index).trim();
}

/**
 * Recorta el mp3 de la llamada para dejar solo el anuncio del saldo:
 *   - Inicio: justo después del último silencio post-DTMF (pausa entre el
 *     menú y el "Tu saldo disponible es…").
 *   - Fin: TAIL_TRIM_SEC segundos antes del final, eliminando el "Para
 *     escuchar nuevamente marca uno" que siempre cierra el anuncio.
 *
 * Algoritmo:
 *   1. Detectar silencios con ffmpeg silencedetect (≥0.5 s, umbral -35 dB).
 *   2. Tomar el ÚLTIMO silencio cuyo final quede al menos BALANCE_MIN_SEC
 *      segundos antes del corte de cola. Ese silencio es la pausa tras el
 *      último DTMF, justo antes de que el IVR diga el saldo.
 *   3. Cortar desde ese punto hasta (duración − TAIL_TRIM_SEC).
 *   4. Si no se detectan silencios útiles, usar cola fija de 30 s como
 *      respaldo (comportamiento anterior).
 */
/**
 * @param tailTrimSec  Segundos a eliminar del final del clip.
 *   - 4 (default): flujo /call — el IVR dicta el saldo y luego añade
 *     "Para escuchar nuevamente marca uno" + una pausa de 20 s antes de colgar.
 *   - 0: flujo /saldo con SM — la llamada cuelga inmediatamente tras detectar
 *     "tu saldo…", así que NO hay outro ni pausa al final.
 */
export async function trimBalanceAudio(buffer: Buffer, tailTrimSec = 4): Promise<Buffer> {
  /** El anuncio del saldo dura al menos este tiempo — evita falsos positivos. */
  const BALANCE_MIN_SEC = 4;
  /** Respaldo si no se detectan silencios útiles. */
  const FALLBACK_TAIL_SEC = 20;

  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(tmpdir(), "saldo-"));
    const inputPath  = join(dir, "full.mp3");
    const outputPath = join(dir, "saldo.mp3");
    await writeFile(inputPath, buffer);

    // ── 1. Duración total ────────────────────────────────────────────────────
    let durationSec = 0;
    try {
      const probe = await run(
        "ffprobe",
        [
          "-v", "error",
          "-show_entries", "format=duration",
          "-of", "default=noprint_wrappers=1:nokey=1",
          inputPath,
        ],
        FFMPEG_OPTS,
      );
      durationSec = parseFloat(probe.stdout.trim());
    } catch {
      return buffer; // sin duración, mandar completa
    }
    if (!durationSec || durationSec < tailTrimSec + 2) return buffer;

    // ── 2. Detectar silencios ────────────────────────────────────────────────
    // -40 dB captura las pausas reales del IVR de Banorte aunque haya algo de
    // ruido de fondo (los -35 dB originales eran demasiado estrictos y a veces
    // no encontraban ningún candidato, cayendo al fallback de cola fija).
    let silenceLog = "";
    try {
      const sd = await run(
        "ffmpeg",
        ["-i", inputPath, "-af", "silencedetect=noise=-40dB:d=0.4", "-f", "null", "-"],
        FFMPEG_OPTS,
      );
      silenceLog = sd.stderr;
    } catch (e: unknown) {
      silenceLog = (e as { stderr?: string }).stderr ?? "";
    }

    const silenceEnds: number[] = [];
    for (const m of silenceLog.matchAll(/silence_end:\s*([\d.]+)/g)) {
      silenceEnds.push(parseFloat(m[1]!));
    }

    // ── 3. Elegir inicio del clip ────────────────────────────────────────────
    // windowEnd: si tailTrimSec = 0 (flujo SM) usamos la duración completa;
    // si tailTrimSec > 0 (flujo /call) recortamos el outro del IVR.
    const windowEnd = durationSec - tailTrimSec;

    // Candidatos: silencios que terminan al menos BALANCE_MIN_SEC antes del
    // corte de cola, para garantizar que el anuncio quede dentro del clip.
    const candidates = silenceEnds.filter(t => t <= windowEnd - BALANCE_MIN_SEC);

    let startSec: number;
    if (candidates.length > 0) {
      // El último candidato = pausa justo antes del "tu saldo es…"
      startSec = candidates[candidates.length - 1]!;
      logger.info({ startSec, windowEnd, durationSec, tailTrimSec, silenceCount: silenceEnds.length }, "balance audio trimmed via silencedetect");
    } else {
      // Respaldo: cola fija desde el final
      startSec = Math.max(0, durationSec - FALLBACK_TAIL_SEC);
      logger.info({ startSec, durationSec, tailTrimSec, silenceCount: silenceEnds.length }, "balance audio trimmed via fixed tail fallback");
    }

    const clipDuration = windowEnd - startSec;
    if (clipDuration < 2) return buffer; // clip demasiado corto: algo salió mal

    // ── 4. Cortar ────────────────────────────────────────────────────────────
    // -ss antes de -i = seek rápido; -t limita la duración del clip de salida.
    // El primer silenceremove elimina el aire inicial. La secuencia
    // areverse→silenceremove→areverse elimina únicamente el silencio final;
    // no toca las pausas naturales dentro de la cantidad anunciada.
    await run(
      "ffmpeg",
      [
        "-y",
        "-ss", String(startSec),
        "-t",  String(clipDuration),
        "-i",  inputPath,
        "-af",
        [
          "silenceremove=start_periods=1:start_duration=0.1:start_threshold=-40dB:detection=peak",
          "areverse",
          "silenceremove=start_periods=1:start_duration=0.25:start_threshold=-40dB:detection=peak",
          "areverse",
        ].join(","),
        "-c:a", "libmp3lame",
        "-q:a", "4",
        outputPath,
      ],
      FFMPEG_OPTS,
    );

    const clip = await readFile(outputPath);
    if (clip.length < 512) return buffer; // corte vacío: respaldo
    return clip;
  } catch (err) {
    logger.warn({ err }, "no se pudo recortar el saldo; se envía audio completo");
    return buffer;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
