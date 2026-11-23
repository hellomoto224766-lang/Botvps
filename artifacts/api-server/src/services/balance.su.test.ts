import { describe, expect, it } from "vitest";
import { formatBalanceMessage } from "./balance";

const FRASE =
  "Su saldo al día de hoy es de 255 pesos y 42 centavos, tu saldo retenido es de 10 pesos para escuchar nuevamente marca uno";

describe("saldo dictado con Su y retenido", () => {
  it("toma el disponible, no el retenido", () => {
    const msg = formatBalanceMessage(FRASE, "5033");
    expect(msg).toContain("255");
    expect(msg).not.toContain("$10\n$10");
  });
});
