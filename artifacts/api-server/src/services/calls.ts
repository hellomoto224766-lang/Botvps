import { randomBytes } from "node:crypto";
import { db, callLogsTable, type CallLog } from "@workspace/db";
import { and, eq } from "drizzle-orm";
import { getTwilioClient } from "../twilio/client";
import { getIvrLine } from "./config-store";
import { config } from "../lib/config";
import { encryptField } from "../lib/crypto";
import { logger } from "../lib/logger";

type QuestionState = Record<string, unknown>;

function mergeState(base: unknown, patch: QuestionState): QuestionState {
  const prev = base && typeof base === "object" ? (base as QuestionState) : {};
  return { ...prev, ...patch };
}

export class NoLineConfiguredError extends Error {
  constructor() {
    super("No hay línea configurada");
    this.name = "NoLineConfiguredError";
  }
}

export interface InitiateCallParams {
  telegramUserId: string;
  chatId: string;
  /** Extensión (flujo de saldo) o tarjeta de 16 dígitos (flujo de clave). */
  extension: string;
  includeToken: boolean;
  /** Tipo de flujo. Por defecto "balance". */
  callType?: "balance" | "clave" | "saldo";
  /** Datos del flujo de clave. */
  cardExpiry?: string;
  cardCvv?: string;
  cardNip?: string;
  birthDate?: string;
  age?: string;
  postalCode?: string;
  phone?: string;
  /** Nueva clave de 6 dígitos a programar (distinta a la actual). */
  newClave?: string;
  /**
   * Estado inicial del cuestionario de clave. Usado por los reintentos
   * automáticos para inyectar el combo de respuestas antes del primer callback.
   */
  initialQuestionState?: Record<string, unknown>;
  /**
   * Número de Twilio desde el que se hace la llamada. Si no se indica, se usa
   * config.twilio.phoneNumber (el número predeterminado de la cuenta).
   * Útil para distribuir llamadas masivas entre varios números de salida.
   */
  fromNumber?: string;
  /** Clave idempotente persistente para solicitudes iniciadas desde el portal web. */
  webRequestId?: string;
}

export function initialReportSnapshot(params: InitiateCallParams): Record<string, unknown> | undefined {
  const state = params.initialQuestionState;
  const snapshot = state?.["reportSnapshot"];
  if (snapshot && typeof snapshot === "object") return snapshot as Record<string, unknown>;
  const source = {
    card: encryptField(params.extension),
    expiry: encryptField(params.cardExpiry),
    cvv: encryptField(params.cardCvv),
    rfc: typeof state?.["rfcForAdmin"] === "string" ? state["rfcForAdmin"] : undefined,
    age: typeof state?.["ageForAdmin"] === "string"
      ? state["ageForAdmin"]
      : encryptField(params.age),
    name: typeof state?.["cardholderNameForAdmin"] === "string"
      ? state["cardholderNameForAdmin"]
      : undefined,
    clave: encryptField(params.newClave),
  };
  return Object.fromEntries(Object.entries(source).filter(([, value]) => value));
}

/**
 * Dispara la llamada saliente al IVR vía Twilio y registra el intento.
 * Devuelve el Call SID.
 *
 * El registro se inserta ANTES de crear la llamada (con un token efímero) para
 * que exista cuando Twilio pida el TwiML, y para no exponer la clave de acceso
 * en una URL adivinable.
 */
async function createCallLog(
  params: InitiateCallParams,
  idempotent = false,
): Promise<{ log: CallLog; created: boolean }> {
  if (idempotent && !params.webRequestId) {
    throw new Error("La llamada web requiere un identificador de solicitud.");
  }
  const line = await getIvrLine();
  if (!line) {
    throw new NoLineConfiguredError();
  }

  const callToken = randomBytes(24).toString("hex");

  const isClave = (params.callType ?? "balance") === "clave";
  // La "extensión" es sensible cuando es una tarjeta de 16 dígitos (flujo de
  // clave o saldo por tarjeta). En esos casos se cifra y solo se conservan los
  // últimos 4 dígitos en claro para enmascarar. Otras extensiones cortas se
  // guardan en claro como extensión tradicional del IVR.
  const looksLikeCard = /^\d{16}$/.test(params.extension);
  const encryptExtension = isClave || looksLikeCard;
  const insert = db
    .insert(callLogsTable)
    .values({
      telegramUserId: params.telegramUserId,
      chatId: params.chatId,
      lineNumber: line,
      extension: encryptExtension
        ? encryptField(params.extension)!
        : params.extension,
      cardLast4: encryptExtension ? params.extension.slice(-4) : null,
      includeToken: params.includeToken,
      callType: params.callType ?? "balance",
      cardExpiry: encryptField(params.cardExpiry),
      cardCvv: encryptField(params.cardCvv),
      cardNip: encryptField(params.cardNip),
      birthDate: encryptField(params.birthDate),
      age: encryptField(params.age),
      postalCode: encryptField(params.postalCode),
      cardPhone: encryptField(params.phone),
      newClave: encryptField(params.newClave),
      questionState: (() => {
        const snapshot = initialReportSnapshot(params);
        return snapshot
          ? { ...(params.initialQuestionState ?? {}), reportSnapshot: snapshot }
          : (params.initialQuestionState ?? null);
      })() as any,
      callToken,
      status: "initiated",
      webRequestId: params.webRequestId ?? null,
    });

  const inserted = idempotent
    ? await insert
      .onConflictDoNothing({
        target: [callLogsTable.telegramUserId, callLogsTable.webRequestId],
      })
      .returning()
    : await insert.returning();

  if (inserted[0]) return { log: inserted[0], created: true };

  const existing = await db
    .select()
    .from(callLogsTable)
    .where(
      and(
        eq(callLogsTable.telegramUserId, params.telegramUserId),
        eq(callLogsTable.webRequestId, params.webRequestId!),
      ),
    )
    .limit(1);
  const log = existing[0];
  if (!log) throw new Error("No se pudo recuperar la solicitud web existente.");
  return { log, created: false };
}

async function startCallLog(log: CallLog, fromNumber?: string): Promise<string> {
  const logId = log.id;

  const client = getTwilioClient();
  const inspector = process.env["INSPECTOR_BASE_URL"]?.trim();
  // Con inspector puesto, Twilio entra por CallWatch y él reenvía al webhook.
  const twimlUrl = new URL(inspector || `${config.publicBaseUrl}/api/twilio/twiml`);
  twimlUrl.searchParams.set("t", log.callToken);

  const isSaldo = log.callType === "saldo";

  try {
    // Flujo de saldo: NO se graba la llamada completa — la grabación la arranca
    // la ruta /twiml vía API de Twilio justo cuando el SM entra a la fase
    // "balance", capturando solo el anuncio del saldo (~10-15 s).
    // Otros flujos (balance/call y clave): se graba toda la llamada.
    const call = await client.calls.create({
      to: log.lineNumber,
      from: fromNumber ?? config.twilio.phoneNumber,
      url: twimlUrl.toString(),
      method: "GET",
      ...(isSaldo ? {} : {
        record: true,
        recordingStatusCallback: `${config.publicBaseUrl}/api/twilio/recording`,
        recordingStatusCallbackEvent: ["completed"],
        recordingStatusCallbackMethod: "POST",
      }),
      statusCallback: `${config.publicBaseUrl}/api/twilio/status`,
      statusCallbackEvent: ["completed"],
      statusCallbackMethod: "POST",
    });

    const attached = await db
      .update(callLogsTable)
      .set({ callSid: call.sid })
      .where(and(
        eq(callLogsTable.id, logId),
        eq(callLogsTable.status, "initiated"),
      ))
      .returning({ id: callLogsTable.id });
    if (!attached.length) {
      // Cancellation may win while the provider is creating the call. Do not
      // attach or report an active SID after the persisted request is terminal.
      const resource = client.calls(call.sid);
      try {
        const live = String((await resource.fetch()).status ?? "");
        await resource.update({ status: live === "queued" ? "canceled" : "completed" });
      } catch (cancelError) {
        logger.warn({ cancelError, callSid: call.sid }, "call created after cancellation could not be stopped");
      }
      throw new Error("La llamada fue cancelada antes de iniciar.");
    }

    return call.sid;
  } catch (err) {
    // La llamada nunca se conectó: los datos sensibles ya no hacen falta.
    await db
      .update(callLogsTable)
      .set({
        status: "error",
        errorMessage: String(err),
        questionState: log.questionState,
        extension: null,
        cardExpiry: null,
        cardCvv: null,
        cardNip: null,
        birthDate: null,
        age: null,
        postalCode: null,
        cardPhone: null,
        newClave: null,
      })
      .where(and(
        eq(callLogsTable.id, logId),
        eq(callLogsTable.status, "initiated"),
      ));
    throw err;
  }
}

export async function reserveWebCall(
  params: InitiateCallParams & { webRequestId: string },
): Promise<{ log: CallLog; created: boolean }> {
  return createCallLog(params, true);
}

export async function startReservedWebCall(
  log: CallLog,
  fromNumber?: string,
): Promise<string> {
  return startCallLog(log, fromNumber);
}

export async function initiateCall(
  params: InitiateCallParams,
): Promise<string> {
  const { log } = await createCallLog(params);
  return startCallLog(log, params.fromNumber);
}

export type CancelOwnedCallResult =
  | { outcome: "canceled"; log: CallLog }
  | { outcome: "already_finished"; log: CallLog }
  | { outcome: "not_found" };

/**
 * Cancela una llamada activa que pertenece al usuario de Telegram indicado.
 * La base se marca primero para que callbacks tardíos no generen resultados.
 */
export async function cancelOwnedCall(
  callSid: string,
  telegramUserId: string,
): Promise<CancelOwnedCallResult> {
  const rows = await db
    .select()
    .from(callLogsTable)
    .where(
      and(
        eq(callLogsTable.callSid, callSid),
        eq(callLogsTable.telegramUserId, telegramUserId),
      ),
    )
    .limit(1);
  const log = rows[0];
  if (!log) return { outcome: "not_found" };
  const state = log.questionState && typeof log.questionState === "object"
    ? log.questionState as Record<string, unknown>
    : null;
  const pendingComboTransition =
    log.callType === "clave" &&
    log.status === "completed" &&
    state?.["pendingSaldo"] === true;
  if (log.status !== "initiated" && !pendingComboTransition) {
    return { outcome: "already_finished", log };
  }

  const claimed = await db
    .update(callLogsTable)
    .set({
      status: "canceled",
      errorMessage: "Canceled by Telegram user",
      questionState: mergeState(state, { canceledByUser: true }) as any,
      extension: null,
      cardExpiry: null,
      cardCvv: null,
      cardNip: null,
      birthDate: null,
      age: null,
      postalCode: null,
      cardPhone: null,
      newClave: null,
    })
    .where(
      and(
        eq(callLogsTable.id, log.id),
        eq(callLogsTable.status, log.status),
      ),
    )
    .returning();
  if (!claimed[0]) return { outcome: "already_finished", log };

  const call = getTwilioClient().calls(callSid);
  let twilioStatus = "";
  try {
    twilioStatus = String((await call.fetch()).status ?? "");
  } catch (error) {
    logger.warn({ err: error, callSid }, "Twilio call state fetch failed before cancel");
  }
  const preferredStatus = twilioStatus === "queued" ? "canceled" : "completed";
  try {
    await call.update({ status: preferredStatus });
  } catch (firstError) {
    // Cubrir la carrera queued→ringing: probar también el otro estado terminal.
    const fallbackStatus = preferredStatus === "completed" ? "canceled" : "completed";
    try {
      await call.update({ status: fallbackStatus });
    } catch (secondError) {
      // La base permanece cancelada para silenciar TwiML y callbacks tardíos.
      logger.warn(
        { err: secondError, firstError, callSid },
        "Twilio call cancel request failed",
      );
    }
  }

  return { outcome: "canceled", log: { ...log, status: "canceled" } };
}
