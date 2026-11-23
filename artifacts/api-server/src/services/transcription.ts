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
export async function transcribeAudio(
  buffer: Buffer,
  filename = "recording.mp3",
): Promise<string> {
  const openai = getClient();
  const file = await toFile(buffer, filename, { type: "audio/mpeg" });
  const result = await openai.audio.transcriptions.create({
    file,
    model: "gpt-4o-mini-transcribe",
    response_format: "json",
    language: "es",
  });
  return result.text ?? "";
}
