import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("./twiml", () => ({
  LISTEN: { timeout: 5, language: "es-MX" },
  RANDOM_TOKEN_LENGTH: 6,
  listenThen: () => { throw new Error("Navigation must not run in terminal tests"); },
  seededDigits: () => { throw new Error("Token generation must not run in these tests"); },
  isGreetingFragment: () => false,
}));
vi.mock("./clave", () => ({
  isTransferPhrase: () => false,
  isServiceUnavailablePhrase: () => false,
}));

const { buildSaldoTwiml } = await import("./saldo");

describe("saldo terminal-result consistency", () => {
  it("D11: a phrase without a monetary amount is not a successful result", () => {
    const result = buildSaldoTwiml({
      inputs: { card: "", accessCode: "", seed: "" },
      speech: "Tu saldo no se pudo consultar.",
      state: { phase: "balance", retries: {}, succeeded: false },
      actionBaseUrl: "https://example.invalid/not-used",
    });
    expect(result.state.succeeded).toBe(false);
    expect(result.state.failReason).toBe("no_balance");
    expect(result.state.balanceText).toBeUndefined();
  });

  it("D12: a terminal success stays successful on a late callback", () => {
    const terminalState = {
      phase: "done" as const,
      retries: {},
      succeeded: true,
      balanceText: "Tu saldo es de 10 pesos.",
    };
    const result = buildSaldoTwiml({
      inputs: { card: "", accessCode: "", seed: "" },
      speech: "",
      state: terminalState,
      actionBaseUrl: "https://example.invalid/not-used",
    });
    expect(result.finished).toBe(true);
    expect(result.state.succeeded).toBe(true);
    expect(result.state.balanceText).toBe(terminalState.balanceText);
  });
});
