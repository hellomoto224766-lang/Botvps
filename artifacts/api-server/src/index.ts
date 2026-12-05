import app from "./app";
import { logger } from "./lib/logger";
import { bot, sendMessageQueued, stopCallProgress } from "./telegram/bot";
import { startTelegram } from "./telegram/startup";
import { listAdminUsers, seedAdminUsers, seedAuthorizedUsers } from "./services/access";
import { config } from "./lib/config";
import { db, callLogsTable } from "@workspace/db";
import { eq, lt, and } from "drizzle-orm";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error("PORT environment variable is required but was not provided.");
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const server = app.listen(port, (err?: Error) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }
  logger.info({ port }, "Server listening");
  void startTelegramBot();
});

function startTelegramBot(): Promise<void> {
  // El webhook necesita botInfo; sin él el middleware responde 503. Si hay base
  // pública (túnel, VPS, Render) siempre habrá webhook, así que siempre es "producción".
  const production =
    process.env["NODE_ENV"] === "production" || Boolean(process.env["PUBLIC_BASE_URL"]);
  const domain = process.env["REPLIT_DOMAINS"]?.split(",")[0]?.trim();
  const webhookBaseUrl = process.env["PUBLIC_BASE_URL"]?.replace(/\/$/, "") ??
    (domain ? `https://${domain}` : undefined);
  return startTelegram({
    bot,
    log: logger,
    production,
    webhookBaseUrl,
    seed: async () => {
      await seedAuthorizedUsers(config.telegram.allowedUserIdsSeed);
      await seedAdminUsers(config.telegram.adminUserIdsSeed);
    },
    adminIds: async () => (await listAdminUsers()).map((admin) => admin.telegramUserId),
  });
}

/**
 * Limpia llamadas atascadas en "initiated" más de 30 minutos.
 * Ocurre cuando Twilio nunca envía el webhook de status (red, crash, etc.)
 * o cuando el servidor se reinició con llamadas en vuelo.
 * Notifica al usuario por Telegram para que sepa que la llamada no llegó.
 */
async function cleanupStaleCalls(): Promise<void> {
  const cutoff = new Date(Date.now() - 30 * 60 * 1000);
  try {
    const result = await db
      .update(callLogsTable)
      .set({ status: "failed" })
      .where(
        and(
          eq(callLogsTable.status, "initiated"),
          lt(callLogsTable.createdAt, cutoff),
        ),
      )
      .returning({
        id:       callLogsTable.id,
        chatId:   callLogsTable.chatId,
        callSid:  callLogsTable.callSid,
        cardLast4: callLogsTable.cardLast4,
        callType: callLogsTable.callType,
      });
    if (result.length === 0) return;

    logger.warn({ ids: result.map((r) => r.id) }, "cleaned up stale initiated calls");

    // Detener la barra de progreso de cada llamada.
    for (const row of result) {
      if (row.callSid) {
        stopCallProgress(row.callSid);
      }
    }

    // Agrupar por chatId para mandar un solo mensaje por usuario.
    const byChatId = new Map<string, typeof result>();
    for (const row of result) {
      if (!row.chatId) continue;
      const list = byChatId.get(row.chatId) ?? [];
      list.push(row);
      byChatId.set(row.chatId, list);
    }

    for (const [chatId, rows] of byChatId) {
      const lines = rows.map((r) => {
        const tipo = r.callType === "clave" ? "🔐 clave" : "💰 saldo";
        return r.cardLast4 ? `${tipo} ****${r.cardLast4}` : tipo;
      });
      const msg =
        `⚠️ ${lines.length === 1 ? "Una llamada se atoró" : `${lines.length} llamadas se atoraron`} y se cerraron automáticamente:\n` +
        lines.map((l) => `• ${l}`).join("\n") +
        "\n\nPodés intentar de nuevo cuando quieras.";
      try {
        void sendMessageQueued(chatId, msg);
      } catch (err) {
        logger.warn({ err, chatId }, "failed to notify user of stale call cleanup");
      }
    }
  } catch (err) {
    logger.warn({ err }, "stale call cleanup failed (non-fatal)");
  }
}

// Limpiar al arrancar y luego cada 10 minutos.
void cleanupStaleCalls();
setInterval(() => void cleanupStaleCalls(), 10 * 60 * 1000);

// Telegraf lanza 'Bot is not running!' si no hubo polling (modo webhook).

// Sin esto el cierre sale con status=1 y corta llamadas en curso.

const safeStop = (signal: string) => {

  try {

    void Promise.resolve(bot.stop(signal)).catch(() => {});
    server.close(() => process.exit(0));
    // Red de seguridad si una conexión no cierra, bajo TimeoutStopSec=15
    setTimeout(() => process.exit(0), 12_000).unref();

  } catch {

    // ya estaba parado

  }

};

process.once("SIGTERM", () => safeStop("SIGTERM"));
process.once("SIGINT", () => safeStop("SIGINT"));
