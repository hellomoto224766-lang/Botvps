import { inspectRouter } from "./routes/inspect";
import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import { bot } from "./telegram/bot";
import { telegramWebhookReady } from "./telegram/startup";

const app: Express = express();

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// El webhook de Telegram debe registrarse ANTES del router de /api para que
// el twilioSignatureGuard no lo intercepte y rechace con 403.
// 503 asks Telegram to redeliver without letting Telegraf cache a failed getMe.
app.post("/api/telegram/webhook", telegramWebhookReady(bot), bot.webhookCallback("/api/telegram/webhook"));
app.use("/api", inspectRouter);

app.use("/api", router);

export default app;
