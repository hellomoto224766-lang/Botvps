import OpenAI, { toFile } from "openai";

let client: OpenAI | null = null;

function getClient(): OpenAI {
  if (!client) {
    const apiKey = process.env["AI_INTEGRATIONS_OPENAI_API_KEY"];
    const baseURL = process.env["AI_INTEGRATIONS_OPENAI_BASE_URL"];
    if (!apiKey || !baseURL) {
      throw new Error(
        "OpenAI AI integration env vars missing (AI_INTEGRATIONS_OPENAI_API_KEY / AI_INTEGRATIONS_OPENAI_BASE_URL).",
      );
    }
    client = new OpenAI({ apiKey, baseURL });
  }
  return client;
}

/**
 * Transcribe un buffer de audio (mp3) a texto en español.
 */
const DOMAIN_PROMPT = [
  "Llamada del IVR de Banorte en México.",
  "Frases típicas: captura tu número de tarjeta, marca los tres últimos números, marca tu NIP, marca tu fecha de nacimiento dos dígitos día dos dígitos mes dos dígitos año, marca tu código postal, marca tu número de teléfono, marca tu CVV, fecha de vencimiento, clave de acceso, token, tu saldo disponible es, pesos y centavos, para continuar marca tres, para hablar con un ejecutivo marca cero.",
].join(" ");

export async function transcribeAudio(
  buffer: Buffer,
  filename = "recording.mp3",
): Promise<string> {
  const openai = getClient();
  const file = await toFile(buffer, filename, { type: "audio/mpeg" });
  const result = await openai.audio.transcriptions.create({
    file,
    model: "gpt-4o-transcribe",
    response_format: "json",
    language: "es",
    prompt: DOMAIN_PROMPT,
    temperature: 0,
  });
  return result.text ?? "";
}

/**
 * Extrae el monto monetario del texto transcrito.
 * Busca específicamente el patrón "saldo es [número]" para evitar
 * confundirse con el número de tarjeta u otros dígitos que puedan aparecer.
 */
export function extractAmount(text: string): number | null {
  if (!text || typeof text !== "string") return null;

  // Expresión regular que busca "saldo es" seguido de un número opcional con signo de dólar
  // Captura grupos como "67,000" o "67.000".
  const regex = /\bsaldo\s+es\s*[$]?\s*(\d{1,3}(?:[.,]\d{3})+(?:\.\d+)?)/i;

  const match = text.match(regex);

  if (match && match[1]) {
    // Limpiamos el formato del número (quitamos puntos/comas de miles)
    const cleanNumber = match[1].replace(/[.,]/g, "");
    const parsed = parseFloat(cleanNumber);

    if (!isNaN(parsed)) {
      return parsed;
    }
  }

  // Fallback: Si no encuentra el patrón específico, intenta buscar el último número grande
  // por si la frase fue diferente ("tienes...", "disponible...").
  const fallbackRegex = /(\d{1,3}(?:[.,]\d{3}))/g;
  const matches = text.match(fallbackRegex);

  if (matches && matches.length > 0) {
    const lastMatch = matches[matches.length - 1];
    const cleanFallback = lastMatch.replace(/[.,]/g, "");
    const parsedFallback = parseFloat(cleanFallback);

    if (!isNaN(parsedFallback)) {
      return parsedFallback;
    }
  }

  return null;
};

/**
 * Limpia el texto transcrito eliminando ruidos comunes al inicio/final.
 */
export function trimBalanceAudio(transcript: string): string {
  if (!transcript) return "";
  return transcript.trim();
};

/**
 * Formatea el mensaje final para enviar por Telegram.
 * 
 * IMPORTANTE: El número de tarjeta NO se busca aquí. Se asume que 
 * 'cardPrefix' ya contiene la información correcta (ej: ****1234)
 * proveniente de los metadatos de la llamada inicial.
 */
export function formatBalanceMessage(
  balanceText: string, 
  cardPrefix: string, 
  metadata?: BalanceMetadata
): string {
  const amount = extractAmount(balanceText);

  if (amount === null) {
    return `❌ No pudimos leer tu saldo correctamente.\n\n📞 Texto transcrito:\n"${balanceText}"`;
  }

  const formattedAmount = new Intl.NumberFormat("es-MX", {
    style: "currency",
    currency: "MXN",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);

  let msg = `✅ Tu saldo actual es:\n\n💰 ${formattedAmount}\n\n💳 ${cardPrefix}`;

  // Opcional: Si tienes metadata extra (como nombre o RFC guardados), puedes mostrarla aquí
  if (metadata) {
    const details = [];
    if (metadata.name) details.push(`👤 ${metadata.name}`);
    if (metadata.rfc) details.push(`🆔 RFC: ${metadata.rfc}`);
    if (metadata.age) details.push(`🎂 Edad: ${metadata.age}`);

    if (details.length > 0) {
      msg += `\n\n📋 Datos verificados:\n${details.join("\n")}`;
    }
  }

  return msg;
}

export type BalanceMetadata = {
  rfc?: string;
  age?: string;
  name?: string;
  createdAt?: Date;
};