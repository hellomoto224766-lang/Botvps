import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Express } from "express";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const PUBLIC_BASE_URL = "https://example.com";
const ACCESS_CODE = "240200";

// Filas que devuelve la consulta a la base (se ajusta en cada prueba).
let mockRows: Array<Record<string, unknown>> = [];

// Registra los `set(...)` que reciben los UPDATE (se revisa en cada prueba).
let mockUpdateCalls: Array<Record<string, unknown>> = [];

// Config falsa: firma desactivada para probar solo la lógica del endpoint.
vi.mock("../lib/config", () => ({
  config: {
    publicBaseUrl: PUBLIC_BASE_URL,
    ivrAccessCode: ACCESS_CODE,
    ivrNewClave: ACCESS_CODE,
    validateTwilioSignature: false,
    // Necesario para que `../lib/crypto` (encryptField/decryptField, usado de
    // verdad -- NO mockeado -- en estas pruebas) derive una clave estable.
    sessionSecret: "test-session-secret-not-a-real-secret",
    twilio: {
      accountSid: "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      authToken: "test-token",
      phoneNumber: "+15550000000",
    },
    telegram: { botToken: "test-bot", allowedUserIdsSeed: [] },
  },
}));

// La base se reemplaza por una cadena de consulta que devuelve `mockRows`.
vi.mock("@workspace/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(mockRows),
        }),
      }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: () => {
          mockUpdateCalls.push(values);
          return Promise.resolve();
        },
      }),
    }),
  },
  callLogsTable: { callToken: "callToken", callSid: "callSid", id: "id" },
}));

// Dependencias externas que no queremos ejercitar desde el endpoint.
vi.mock("../services/transcription", () => ({
  transcribeAudio: vi.fn(() => Promise.resolve("")),
}));
vi.mock("../telegram/bot", () => ({
  bot: {
    telegram: {
      sendMessage:     vi.fn(() => Promise.resolve()),
      sendAudio:       vi.fn(() => Promise.resolve()),
      editMessageText: vi.fn(() => Promise.resolve()),
      deleteMessage:   vi.fn(() => Promise.resolve()),
    },
  },
  startCallProgress:       vi.fn(() => Promise.resolve()),
  stopCallProgress:        vi.fn(),
  transitionCallProgress:  vi.fn(),
  sendMessageQueued:       vi.fn(() => Promise.resolve()),
  sendDataLookupPrompt:    vi.fn(() => Promise.resolve()),
  notifyMasaldoComboEnd:   vi.fn(),
  notifyMassCallEnd:       vi.fn(),
  registerMasaldoBatch:    vi.fn(),
  markCardBlocked:         vi.fn(),
}));
vi.mock("../services/calls", () => ({
  initiateCall: vi.fn(() => Promise.resolve("CA-auto-saldo-sid")),
}));
vi.mock("../services/config-store", () => ({
  getIvrLine:           vi.fn(() => Promise.resolve("+15551234567")),
  getTwilioFromNumbers: vi.fn(() => Promise.resolve([])),
  getIvrAccessCode:     vi.fn(() => Promise.resolve(ACCESS_CODE)),
}));
vi.mock("../services/access", () => ({
  getUserDefaultClave:  vi.fn(() => Promise.resolve(null)),
  refundUserCredits:    vi.fn(() => Promise.resolve()),
  refundSaldoCreditOnce: vi.fn(() => Promise.resolve(true)),
}));

// Se importan después de declarar los mocks (vi.mock se iza al inicio).
const { default: twilioRouter } = await import("./twilio");
const { transcribeAudio } = await import("../services/transcription");
const { bot, sendMessageQueued, sendDataLookupPrompt } = await import("../telegram/bot");
const { initiateCall } = await import("../services/calls");
const { refundUserCredits, refundSaldoCreditOnce } = await import("../services/access");
// Cifrado REAL (no mockeado): para probar que el endpoint descifra la
// tarjeta antes de marcarla, en vez de mandar el texto cifrado tal cual.
const { encryptField } = await import("../lib/crypto");

// Referencias reales para no ralentizar los reintentos ni romper el fetch local.
const realFetch = globalThis.fetch.bind(globalThis);
const realSetTimeout = globalThis.setTimeout.bind(globalThis);

/** Deja avanzar los microtasks pendientes del trabajo en segundo plano. */
async function flush(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app: Express = express();
  app.use(express.urlencoded({ extended: true }));
  app.use("/api", twilioRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

beforeEach(() => {
  mockRows = [];
  mockUpdateCalls = [];
  vi.clearAllMocks();
});

describe("GET /api/twilio/twiml", () => {
  it("rechaza (404 <Reject/>) cuando falta el token", async () => {
    const res = await fetch(`${baseUrl}/api/twilio/twiml`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/xml");
    expect(await res.text()).toBe("<Response><Reject/></Response>");
  });

  it("rechaza (404 <Reject/>) cuando el token está vacío", async () => {
    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=`);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("<Response><Reject/></Response>");
  });

  it("rechaza (404 <Reject/>) cuando el token no existe en la base", async () => {
    mockRows = []; // ninguna llamada coincide con el token
    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=desconocido`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/xml");
    expect(await res.text()).toBe("<Response><Reject/></Response>");
  });

  it("una llamada cancelada cuelga sin continuar el flujo ni persistir cambios", async () => {
    const token = "cancelada";
    mockRows = [
      {
        id: 99,
        callToken: token,
        callType: "saldo",
        status: "canceled",
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<Response><Hangup/></Response>");
    expect(mockUpdateCalls).toHaveLength(0);
  });

  // ── Flujo de saldo: máquina de estados por frases del IVR ──────────────────

  it("el request inicial (GET) manda el 3 con speechTimeout=2.5 y persiste fase menu", async () => {
    const token = "abc123";
    mockRows = [
      { id: 1, extension: "1234", includeToken: true, callToken: token, callType: "balance" },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/xml");
    const body = await res.text();
    expect(body).toContain('<Play digits="3"');
    expect(body).toContain('speechTimeout="2.5"');
    // La action URL no incluye &step=N, solo el token.
    expect(body).toContain(`t=${token}`);
    expect(body).not.toContain("step=1");
    expect(mockUpdateCalls[0]?.["questionState"]).toEqual({
      phase: "menu",
      retries: {},
      succeeded: false,
    });
  });

  it("descifra la tarjeta antes de marcarla (regresión: mandaba el texto cifrado tal cual)", async () => {
    const token = "saldo-encrypted";
    const realCard = "4111111111111111";
    mockRows = [
      {
        id: 40,
        extension: encryptField(realCard),
        includeToken: false,
        callToken: token,
        callType: "saldo",
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<Play digits="3"');

    // Callback con prompt de cuenta: debe marcar la tarjeta DESCIFRADA.
    mockRows = [
      {
        id: 40,
        extension: encryptField(realCard),
        includeToken: false,
        callToken: token,
        callType: "saldo",
        questionState: { phase: "menu", retries: {}, succeeded: false },
      },
    ];
    const res2 = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "Captura tu número de cuenta, plástico o crédito.",
      }).toString(),
    });
    expect(res2.status).toBe(200);
    const body2 = await res2.text();
    expect(body2).toContain(`<Play digits="ww${realCard}"`);
    expect(body2).not.toContain("v1:");
  });

  it("fase menu: solo oye el saludo → re-escucha sin mandar la tarjeta (regresión: mandaba la tarjeta a ciegas)", async () => {
    const token = "saldo-greeting-only";
    mockRows = [
      {
        id: 41,
        extension: "5264246813688669",
        includeToken: false,
        callToken: token,
        callType: "saldo",
        questionState: { phase: "menu", retries: {}, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ SpeechResult: "noche" }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    // No debe mandar tonos todavía.
    expect(body).not.toContain("<Play");
    expect(body).toContain("<Gather");
    expect(body).toContain('speechTimeout="2.5"');
    expect(mockUpdateCalls[0]?.["questionState"]).toMatchObject({
      phase: "menu",
      retries: { menu: 1 },
    });
  });

  it("el request inicial de /saldo usa speechTimeout=2.5 igual que balance", async () => {
    const token = "saldo-init";
    mockRows = [
      {
        id: 2,
        extension: "4111111111111111",
        includeToken: true,
        callToken: token,
        callType: "saldo",
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('<Play digits="3"');
    expect(body).toContain('speechTimeout="2.5"');
    expect(mockUpdateCalls[0]?.["questionState"]).toMatchObject({ phase: "menu" });
  });

  it("fase menu: prompt de cuenta detectado → manda la tarjeta y pasa a fase card", async () => {
    const token = "saldo-step1";
    mockRows = [
      {
        id: 29,
        chatId: "555",
        extension: "4111111111111111",
        includeToken: true,
        callToken: token,
        callType: "saldo",
        questionState: { phase: "menu", retries: {}, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "Captura tu número de cuenta.",
      }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('<Play digits="ww4111111111111111"');
    expect(mockUpdateCalls[0]?.["questionState"]).toMatchObject({ phase: "card" });
  });

  it("fase card: IVR rechaza la tarjeta → la reenvía; al 4.º rechazo cuelga", async () => {
    const token = "saldo-card-reject";
    // retries.card = 3 → el siguiente rechazo agota los intentos → colgar
    mockRows = [
      {
        id: 31,
        chatId: "555",
        extension: "4111111111111111",
        includeToken: false,
        callToken: token,
        callType: "saldo",
        questionState: { phase: "card", retries: { card: 3 }, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "Tu número de cuenta es inválido.",
      }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("<Hangup");
    expect(mockUpdateCalls[0]?.["questionState"]).toMatchObject({
      phase: "done",
      succeeded: false,
    });
  });

  it("fase card: prompt de token → selecciona opción 2 e inicia baile de token", async () => {
    const token = "saldo-token-prompt";
    mockRows = [
      {
        id: 30,
        chatId: "555",
        extension: "4111111111111111",
        includeToken: true,
        callToken: token,
        callType: "saldo",
        questionState: { phase: "card", retries: {}, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "Ingresa el código de tu token celular.",
      }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('<Play digits="ww2"');
    expect(mockUpdateCalls[0]?.["questionState"]).toMatchObject({ phase: "token_r1" });
  });

  it("fase card: cualquier prompt que no es token ni rechazo → envía la clave de acceso", async () => {
    const token = "saldo-code-prompt";
    mockRows = [
      {
        id: 32,
        chatId: "555",
        extension: "4111111111111111",
        includeToken: false,
        callToken: token,
        callType: "saldo",
        questionState: { phase: "card", retries: {}, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "Captura tu clave de acceso de seis dígitos.",
      }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(`<Play digits="w${ACCESS_CODE}"`);
    expect(mockUpdateCalls[0]?.["questionState"]).toMatchObject({ phase: "code" });
  });

  it("fase code: respuesta no rechazada → manda primer '1' y pasa a confirm1", async () => {
    const token = "saldo-code-ok";
    mockRows = [
      {
        id: 33,
        chatId: "555",
        extension: "4111111111111111",
        includeToken: false,
        callToken: token,
        callType: "saldo",
        questionState: { phase: "code", retries: {}, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "Su saldo disponible es de dos mil pesos.",
      }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    // Primer "1" con pausa mínima (w en vez de wwww); confirm1 recibe el segundo
    expect(body).toContain('<Play digits="w1"');
    expect(body).not.toContain("<Hangup");
    expect(mockUpdateCalls[0]?.["questionState"]).toMatchObject({ phase: "confirm1" });
  });

  it("fase code: primer rechazo → reenvía clave y permanece en fase code", async () => {
    const token = "saldo-code-reject-1";
    mockRows = [
      {
        id: 36,
        chatId: "555",
        extension: "4111111111111111",
        includeToken: false,
        callToken: token,
        callType: "saldo",
        // retries.code vacío → primer rechazo → n=1 ≤ 2 → reintenta
        questionState: { phase: "code", retries: {}, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "La clave de acceso es inválida.",
      }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain(`<Play digits="w${ACCESS_CODE}"`);
    expect(body).not.toContain("<Hangup");
    expect(mockUpdateCalls[0]?.["questionState"]).toMatchObject({
      phase: "code",
      retries: { code: 1 },
    });
  });

  it("fase code: tercer rechazo (retries.code=2) → ya no reintenta, cuelga con succeeded=false", async () => {
    const token = "saldo-code-reject-3";
    mockRows = [
      {
        id: 37,
        chatId: "555",
        extension: "4111111111111111",
        includeToken: false,
        callToken: token,
        callType: "saldo",
        // retries.code=2 → siguiente rechazo → n=3 > 2 → colgar
        questionState: { phase: "code", retries: { code: 2 }, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "La clave de acceso es inválida.",
      }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("<Hangup");
    expect(body).not.toContain(`<Play digits="w${ACCESS_CODE}"`);
    expect(mockUpdateCalls[0]?.["questionState"]).toMatchObject({
      phase: "done",
      succeeded: false,
    });
  });

  it("fase confirm1 → manda segundo '1' y pasa a fase balance (escuchando saldo)", async () => {
    const token = "saldo-confirm1";
    mockRows = [
      {
        id: 34,
        chatId: "555",
        extension: "4111111111111111",
        includeToken: false,
        callToken: token,
        callType: "saldo",
        questionState: { phase: "confirm1", retries: {}, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "Presione uno para más opciones.",
      }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('<Play digits="w1"');
    expect(body).not.toContain("<Hangup");
    expect(body).toContain("<Gather");
    expect(mockUpdateCalls[0]?.["questionState"]).toMatchObject({ phase: "balance" });
  });

  it("fase balance: detecta 'tu saldo' → guarda texto y cuelga con succeeded=true", async () => {
    const token = "saldo-balance-detected";
    mockRows = [
      {
        id: 35,
        chatId: "555",
        extension: "4111111111111111",
        includeToken: false,
        callToken: token,
        callType: "saldo",
        questionState: { phase: "balance", retries: {}, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "Tu saldo es de tres mil quinientos pesos.",
      }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("<Hangup");
    expect(mockUpdateCalls[0]?.["questionState"]).toMatchObject({
      phase: "done",
      succeeded: true,
      balanceText: "Tu saldo es de tres mil quinientos pesos.",
    });
    await flush();
    expect(vi.mocked(sendDataLookupPrompt)).toHaveBeenCalledWith("555", 35);
  });

  it("fase balance: sin 'tu saldo' → sigue escuchando (retry)", async () => {
    const token = "saldo-balance-retry";
    mockRows = [
      {
        id: 36,
        chatId: "555",
        extension: "4111111111111111",
        includeToken: false,
        callToken: token,
        callType: "saldo",
        questionState: { phase: "balance", retries: {}, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "Un momento por favor.",
      }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    // Sin "tu saldo" → primer reintento: manda "1" más y sigue escuchando.
    expect(body).not.toContain("<Hangup");
    expect(body).toContain("<Gather");
    expect(body).toContain('<Play digits="w1"');
    expect(mockUpdateCalls[0]?.["questionState"]).toMatchObject({ phase: "balance" });
  });

  // ── Mensajes de fallo específicos según la causa ───────────────────────────

  it("tarjeta rechazada tras agotar reintentos → mensaje específico de tarjeta", async () => {
    const token = "saldo-card-reject-exhausted";
    mockRows = [
      {
        id: 50,
        chatId: "777",
        extension: "4111111111111111",
        includeToken: false,
        callToken: token,
        callType: "saldo",
        // retries.card=3 → próximo rechazo: n=4 > 3 → colgar con card_rejected
        questionState: { phase: "card", retries: { card: 3 }, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "El número de tarjeta ingresado es inválido.",
      }).toString(),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<Hangup");

    await flush();
    const messages = vi.mocked(sendMessageQueued).mock.calls.map((c) => String(c[1]));
    expect(messages.some((m) => m.includes("bloqueo de clave"))).toBe(true);
    // No debe usar el mensaje genérico
    expect(messages.every((m) => !m.includes("No se logró consultar el saldo"))).toBe(true);
  });

  it("transferencia a ejecutivo detectada → mensaje específico de transferencia", async () => {
    const token = "saldo-transfer-detected";
    mockRows = [
      {
        id: 51,
        chatId: "777",
        extension: "4111111111111111",
        includeToken: false,
        callToken: token,
        callType: "saldo",
        questionState: { phase: "code", retries: {}, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "Le vamos a transferir con un ejecutivo.",
      }).toString(),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<Hangup");

    await flush();
    const messages = vi.mocked(sendMessageQueued).mock.calls.map((c) => String(c[1]));
    expect(messages.some((m) => m.includes("bloqueo de clave"))).toBe(true);
    expect(messages.every((m) => !m.includes("No se logró consultar el saldo"))).toBe(true);
  });

  it("clave de acceso rechazada tras agotar reintentos → mensaje específico de clave", async () => {
    const token = "saldo-code-reject-exhausted";
    mockRows = [
      {
        id: 52,
        chatId: "777",
        extension: "4111111111111111",
        includeToken: false,
        callToken: token,
        callType: "saldo",
        // retries.code=2 → próximo rechazo: n=3 > 2 → colgar con code_rejected
        questionState: { phase: "code", retries: { code: 2 }, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "La clave de acceso ingresada es inválida.",
      }).toString(),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<Hangup");

    await flush();
    const messages = vi.mocked(sendMessageQueued).mock.calls.map((c) => String(c[1]));
    expect(messages.some((m) => m.includes("clave de acceso fue rechazada"))).toBe(true);
    expect(messages.every((m) => !m.includes("No se logró consultar el saldo"))).toBe(true);
  });

  it("saldo no detectado tras reintentos → mensaje de no-balance", async () => {
    const token = "saldo-no-balance-exhausted";
    mockRows = [
      {
        id: 53,
        chatId: "777",
        extension: "4111111111111111",
        includeToken: false,
        callToken: token,
        callType: "saldo",
        // retries.balance=1 → próximo intento: n=2 > 1 → colgar con no_balance
        questionState: { phase: "balance", retries: { balance: 1 }, succeeded: false },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "Gracias por comunicarse con Banorte.",
      }).toString(),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<Hangup");

    await flush();
    const messages = vi.mocked(sendMessageQueued).mock.calls.map((c) => String(c[1]));
    expect(messages.some((m) => m.includes("No se detectó el saldo"))).toBe(true);
    expect(messages.every((m) => !m.includes("No se logró consultar el saldo"))).toBe(true);
  });

  it("el saludo del flujo de clave persiste el estado en fase prefix", async () => {
    const token = "clave-greeting";
    mockRows = [
      {
        id: 101,
        chatId: "555",
        extension: "4111111111111111",
        includeToken: false,
        callToken: token,
        callType: "clave",
        cardExpiry: "1230",
        cardCvv: "123",
        birthDate: "01011990",
        age: "35",
        postalCode: "10001",
        questionState: null,
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/xml");

    // El saludo solo escucha; persiste el estado pero aún no notifica ni completa.
    expect(mockUpdateCalls).toHaveLength(1);
    const persisted = mockUpdateCalls[0]!;
    expect((persisted["questionState"] as { phase: string }).phase).toBe(
      "prefix",
    );
    expect(persisted["status"]).toBeUndefined();
    expect(vi.mocked(bot.telegram.sendMessage)).not.toHaveBeenCalled();
  });

  it("una llamada de clave exitosa notifica 'clave generada' una sola vez y marca completed", async () => {
    const token = "clave-ok";
    mockRows = [
      {
        id: 102,
        chatId: "555",
        extension: "4111111111111111",
        cardLast4: "1111",
        includeToken: false,
        callToken: token,
        callType: "clave",
        cardExpiry: "1230",
        cardCvv: "123",
        birthDate: "01011990",
        age: "35",
        postalCode: "10001",
        // En fase "verify" el IVR confirma el éxito real con su frase de creación.
        questionState: {
          phase: "verify",
          prefixStep: 0,
          attempts: {},
          qcount: 1,
          succeeded: false,
        },
      },
    ];

    const res = await fetch(`${baseUrl}/api/twilio/twiml?t=${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        SpeechResult: "Tu clave ha sido creada exitosamente.",
      }).toString(),
    });
    expect(res.status).toBe(200);

    // Se persiste el estado final con status completed en una sola actualización.
    expect(mockUpdateCalls).toHaveLength(1);
    const persisted = mockUpdateCalls[0]!;
    expect(persisted["status"]).toBe("completed");
    expect((persisted["questionState"] as { succeeded: boolean }).succeeded).toBe(
      true,
    );
    // Al terminar la llamada se borran los datos sensibles (incluida la tarjeta).
    expect(persisted["extension"]).toBeNull();
    expect(persisted["cardCvv"]).toBeNull();
    expect(persisted["cardExpiry"]).toBeNull();
    expect(persisted["birthDate"]).toBeNull();
    expect(persisted["age"]).toBeNull();
    expect(persisted["postalCode"]).toBeNull();

    // La notificación de éxito se envía exactamente una vez.
    expect(vi.mocked(sendMessageQueued)).toHaveBeenCalledTimes(1);
    const message = String(
      vi.mocked(sendMessageQueued).mock.calls[0]?.[1],
    );
    expect(message).toContain("Clave programada");
    expect(message).toContain("1111"); // últimos 4 de la tarjeta
  });
});

describe("POST /api/twilio/recording", () => {
  const LOG = {
    id: 42,
    callSid: "CA123",
    chatId: "555",
    extension: "1234",
  };
  const TWILIO_URL =
    "https://api.twilio.com/2010-04-01/Accounts/ACxxx/Recordings/RE1";

  // Descarga a interceptar: por defecto entrega audio; se ajusta por prueba.
  let downloadResponse: () => Promise<Response>;

  beforeEach(() => {
    downloadResponse = () =>
      Promise.resolve(new Response(Buffer.from("audio-bytes")));

    // Solo interceptamos la descarga de Twilio; el fetch al servidor local pasa.
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string | URL | Request, opts?: RequestInit) => {
        if (String(url).includes("twilio.com")) return downloadResponse();
        return realFetch(url as string, opts);
      }),
    );

    // Colapsamos solo la espera de reintento (2000ms) para no ralentizar el test.
    vi.stubGlobal(
      "setTimeout",
      ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) =>
        realSetTimeout(fn, ms === 2000 ? 5 : ms, ...args)) as typeof setTimeout,
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function postRecording(
    body: Record<string, string>,
  ): Promise<Response> {
    return fetch(`${baseUrl}/api/twilio/recording`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
    });
  }

  it("ignora una RecordingUrl que no es de Twilio", async () => {
    mockRows = [LOG];
    const res = await postRecording({
      CallSid: LOG.callSid,
      RecordingUrl: "https://evil.example.com/audio",
      RecordingDuration: "12",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<Response/>");

    await flush();
    expect(vi.mocked(bot.telegram.sendAudio)).not.toHaveBeenCalled();
    expect(mockUpdateCalls).toHaveLength(0);
  });

  it("descarga, envía audio + transcripción y marca la llamada completed", async () => {
    mockRows = [LOG];
    vi.mocked(transcribeAudio).mockResolvedValueOnce("Hola, soy el asistente.");

    const res = await postRecording({
      CallSid: LOG.callSid,
      RecordingUrl: TWILIO_URL,
      RecordingDuration: "30",
    });
    expect(res.status).toBe(200);

    await vi.waitFor(() => {
      expect(
        mockUpdateCalls.some((c) => c["status"] === "completed"),
      ).toBe(true);
    });

    // Se envió el audio descargado.
    const audioCall = vi.mocked(bot.telegram.sendAudio).mock.calls[0];
    expect(audioCall?.[0]).toBe(LOG.chatId);
    expect((audioCall?.[1] as { source: Buffer }).source).toBeInstanceOf(
      Buffer,
    );

    // Sin saldo detectado → mensaje de error corto.
    const messages = vi
      .mocked(sendMessageQueued)
      .mock.calls.map((c) => String(c[1]));
    expect(messages.some((m) => m.includes("Hubo un error al consultar el saldo"))).toBe(
      true,
    );

    const completed = mockUpdateCalls.find((c) => c["status"] === "completed");
    expect(completed).toMatchObject({
      status: "completed",
      recordingUrl: `${TWILIO_URL}.mp3`,
      recordingDurationSec: "30",
      transcription: "Hola, soy el asistente.",
    });
  });

  it("avisa cuando no hay voz para transcribir pero igual marca completed", async () => {
    mockRows = [LOG];
    vi.mocked(transcribeAudio).mockResolvedValueOnce("   ");

    await postRecording({
      CallSid: LOG.callSid,
      RecordingUrl: TWILIO_URL,
    });

    await vi.waitFor(() => {
      expect(
        mockUpdateCalls.some((c) => c["status"] === "completed"),
      ).toBe(true);
    });

    const messages = vi
      .mocked(sendMessageQueued)
      .mock.calls.map((c) => String(c[1]));
    expect(messages.some((m) => m.includes("Hubo un error al consultar el saldo"))).toBe(true);
  });

  it("marca error y notifica cuando falla la descarga", async () => {
    mockRows = [LOG];
    downloadResponse = () => Promise.reject(new Error("network down"));

    await postRecording({
      CallSid: LOG.callSid,
      RecordingUrl: TWILIO_URL,
    });

    await vi.waitFor(() => {
      expect(mockUpdateCalls.some((c) => c["status"] === "error")).toBe(true);
    });

    expect(vi.mocked(bot.telegram.sendAudio)).not.toHaveBeenCalled();
    const messages = vi
      .mocked(sendMessageQueued)
      .mock.calls.map((c) => String(c[1]));
    expect(messages.some((m) => m.includes("error procesando"))).toBe(true);
  });

  it("ignora la grabación de una llamada desconocida", async () => {
    mockRows = []; // ningún registro coincide con el CallSid
    await postRecording({
      CallSid: "CA-desconocido",
      RecordingUrl: TWILIO_URL,
    });

    await flush();
    expect(vi.mocked(bot.telegram.sendAudio)).not.toHaveBeenCalled();
    expect(mockUpdateCalls).toHaveLength(0);
  });
});

describe("POST /api/twilio/status", () => {
  const LOG = { id: 7, callSid: "CA777", chatId: "999", extension: "5678" };

  async function postStatus(
    body: Record<string, string>,
  ): Promise<Response> {
    return fetch(`${baseUrl}/api/twilio/status`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body).toString(),
    });
  }

  it.each(["busy", "no-answer", "failed", "canceled"])(
    "actualiza el registro y notifica cuando el estado es %s",
    async (status) => {
      mockRows = [LOG];
      const res = await postStatus({
        CallSid: LOG.callSid,
        CallStatus: status,
      });
      expect(res.status).toBe(204);

      await vi.waitFor(() => {
        expect(mockUpdateCalls.some((c) => c["status"] === status)).toBe(true);
      });

      const messages = vi
        .mocked(sendMessageQueued)
        .mock.calls.map((c) => String(c[1]));
      expect(messages.some((m) => m.includes("No se logró"))).toBe(true);
    },
  );

  it("no actualiza ni notifica en un estado exitoso (completed) del flujo de saldo", async () => {
    // Sin callType (flujo de saldo): 'completed' no dispara ninguna notificación.
    mockRows = [{ ...LOG, callType: "balance" }];
    await postStatus({ CallSid: LOG.callSid, CallStatus: "completed" });

    await flush();
    expect(mockUpdateCalls).toHaveLength(0);
    expect(vi.mocked(bot.telegram.sendMessage)).not.toHaveBeenCalled();
  });

  it("una llamada de clave que termina en completed sin éxito notifica el fallo", async () => {
    mockRows = [
      {
        ...LOG,
        extension: encryptField("4111111111111111"),
        cardLast4: "1111",
        callType: "clave",
        cardExpiry: encryptField("0427"),
        cardCvv: encryptField("123"),
        questionState: {
          phase: "done",          // SM completó su ciclo (fracaso deliberado)
          prefixStep: 3,
          attempts: {},
          qcount: 5,
          succeeded: false,
          comboIndex: 4, // llamada inicial + 5 reintentos → límite de 6 alcanzado
           rfcForAdmin: encryptField("ABCD900101XX1"),
           ageForAdmin: encryptField("35"),
           cardholderNameForAdmin: encryptField("ANA TEST"),
        },
      },
    ];

    await postStatus({ CallSid: LOG.callSid, CallStatus: "completed" });

    await vi.waitFor(() => {
      expect(mockUpdateCalls.some((c) => c["status"] === "failed")).toBe(true);
    });

    // Al fallar la llamada de clave también se borran los datos sensibles.
    const failed = mockUpdateCalls.find((c) => c["status"] === "failed")!;
    expect((failed["questionState"] as { failReason?: string }).failReason).toBe(
      "combos_exhausted",
    );
    expect(failed["extension"]).toBeNull();
    expect(failed["cardCvv"]).toBeNull();
    expect(failed["cardExpiry"]).toBeNull();
    expect(failed["postalCode"]).toBeNull();
    const snapshot = (failed["questionState"] as { reportSnapshot?: Record<string, string> }).reportSnapshot!;
    expect(snapshot.card).toBeTruthy();
    expect(snapshot.card).not.toBe("4111111111111111");
    expect(snapshot.cvv).not.toBe("123");
    expect(snapshot.rfc).not.toBe("ABCD900101XX1");
    expect(snapshot.name).not.toBe("ANA TEST");

    // El fallo se notifica exactamente una vez.
    expect(vi.mocked(sendMessageQueued)).toHaveBeenCalledTimes(1);
    const message = String(
      vi.mocked(sendMessageQueued).mock.calls[0]?.[1],
    );
    expect(message).toContain("No se logró");
  });

  it("un estado Twilio fallido normaliza la causa y conserva el borrado sensible", async () => {
    mockRows = [{
      ...LOG,
      callType: "clave",
      questionState: { phase: "questionnaire", attempts: {}, qcount: 1, succeeded: false },
    }];

    await postStatus({ CallSid: LOG.callSid, CallStatus: "failed" });

    await vi.waitFor(() => {
      expect(mockUpdateCalls.some((c) =>
        c["status"] === "failed" &&
        (c["questionState"] as { failReason?: string })?.failReason === "twilio_call_failed",
      )).toBe(true);
    });
    const update = mockUpdateCalls.find((c) => c["status"] === "failed")!;
    expect((update["questionState"] as { phase: string }).phase).toBe("done");
    expect(update["extension"]).toBeNull();
  });

  it("el IVR cuelga antes de terminar → continúa con la siguiente combinación", async () => {
    mockRows = [
      {
        ...LOG,
        extension: "4111111111111111",
        cardLast4: "1111",
        callType: "clave",
        questionState: {
          phase: "questionnaire", // SM nunca llegó a "done" → banco colgó
          prefixStep: 2,
          attempts: { card: 1 },
          qcount: 1,
          succeeded: false,
          comboIndex: 1,
        },
      },
    ];

    await postStatus({ CallSid: LOG.callSid, CallStatus: "completed" });

    await vi.waitFor(() => {
      expect(mockUpdateCalls.some((c) => c["status"] === "failed")).toBe(true);
    });

    // El intento anterior se marca fallido y sus datos sensibles se limpian.
    const failed = mockUpdateCalls.find((c) => c["status"] === "failed")!;
    expect(failed["extension"]).toBeNull();

    // La siguiente llamada usa el combo posterior en lugar de abortar el flujo.
    expect(vi.mocked(initiateCall)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(initiateCall).mock.calls[0]?.[0].initialQuestionState)
      .toMatchObject({ comboIndex: 2 });
    expect(vi.mocked(sendMessageQueued)).not.toHaveBeenCalled();
  });

  it("flujo combinado (pendingSaldo): clave exitosa lanza la consulta de saldo con la tarjeta correcta", async () => {
    const card = "4111111111111111";
    mockRows = [
      {
        ...LOG,
        extension: encryptField(card), // tarjeta cifrada, igual que en producción
        cardLast4: "1111",
        telegramUserId: "999",
        includeToken: true,
        callType: "clave",
        questionState: {
          phase: "done",
          prefixStep: 0,
          attempts: {},
          qcount: 3,
          succeeded: true,
          pendingSaldo: true,
        },
      },
    ];

    await postStatus({ CallSid: LOG.callSid, CallStatus: "completed" });

    // Esperar a que el bloque async de handleStatus complete.
    await vi.waitFor(() => {
      expect(vi.mocked(initiateCall)).toHaveBeenCalledTimes(1);
    });

    // initiateCall debe recibir la tarjeta descifrada (no el cifrado) y callType saldo.
    const callArgs = vi.mocked(initiateCall).mock.calls[0]![0];
    expect(callArgs.callType).toBe("saldo");
    expect(callArgs.extension).toBe(card);

    // extension del log de clave debe quedar borrada.
    expect(mockUpdateCalls.some((c) => c["extension"] === null)).toBe(true);

    // No se envía mensaje de error (la llamada de saldo se inició OK).
    expect(vi.mocked(sendMessageQueued)).not.toHaveBeenCalled();
    // Éxito: NO se reembolsa el crédito de saldo.
    expect(vi.mocked(refundSaldoCreditOnce)).not.toHaveBeenCalled();
  });

  it("flujo combinado (pendingSaldo): clave falla con combos agotados → reembolsa crédito de saldo", async () => {
    mockRows = [
      {
        ...LOG,
        extension: "4111111111111111",
        cardLast4: "1111",
        telegramUserId: "999",
        callType: "clave",
        questionState: {
          phase: "done",
          prefixStep: 3,
          attempts: {},
          qcount: 5,
          succeeded: false,
          pendingSaldo: true,
          comboIndex: 4, // llamada inicial + 5 reintentos → límite agotado
        },
      },
    ];

    await postStatus({ CallSid: LOG.callSid, CallStatus: "completed" });

    await vi.waitFor(() => {
      expect(vi.mocked(refundSaldoCreditOnce)).toHaveBeenCalledTimes(1);
    });

    // El reembolso debe ser exactamente 0.10 crédito (SALDO_COST).
    expect(vi.mocked(refundSaldoCreditOnce).mock.calls[0]![2]).toBeCloseTo(0.10);

    // También debe llegar el mensaje de fallo.
    expect(vi.mocked(sendMessageQueued)).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(sendMessageQueued).mock.calls[0]![1])).toContain("No se logró");
  });

  it("una llamada de clave ya exitosa NO vuelve a notificar en completed", async () => {
    // El éxito ya se notificó en handleTwiml; el 'completed' no debe duplicar aviso.
    mockRows = [
      {
        ...LOG,
        extension: "4111111111111111",
        callType: "clave",
        questionState: {
          phase: "done",
          prefixStep: 0,
          attempts: {},
          qcount: 2,
          succeeded: true,
        },
      },
    ];

    await postStatus({ CallSid: LOG.callSid, CallStatus: "completed" });

    await flush();
    expect(mockUpdateCalls).toHaveLength(0);
    expect(vi.mocked(bot.telegram.sendMessage)).not.toHaveBeenCalled();
  });

  it("ignora el estado de una llamada desconocida", async () => {
    mockRows = [];
    await postStatus({ CallSid: "CA-nope", CallStatus: "failed" });

    await flush();
    expect(mockUpdateCalls).toHaveLength(0);
    expect(vi.mocked(bot.telegram.sendMessage)).not.toHaveBeenCalled();
  });
});
