import { describe, expect, it } from "vitest";
import { extractBalanceText, extractRetainedBalanceText, formatBalanceMessage } from "./balance";

const FULL =
  "Buenos días. Captura tu número de cuenta, plástico, cliente o crédito. " +
  "Captura tu clave de acceso. Consultar los saldos, movimientos o estados " +
  "de cuenta, marca 1. Para escuchar el saldo de tu cuenta, marca 1. " +
  "Tu saldo al día de hoy es de 63,877 pesos y 24 centavos. Tu saldo " +
  "retenido es de 236 pesos y 61 centavos.";

describe("extractBalanceText", () => {
  it("recorta desde 'Tu saldo' hasta justo antes del saldo retenido", () => {
    const out = extractBalanceText(FULL);
    expect(out.startsWith("Tu saldo al día de hoy")).toBe(true);
    expect(out).toContain("63,877 pesos");
    // No debe incluir el saldo retenido (solo el disponible).
    expect(out).not.toContain("saldo retenido");
    expect(out).not.toContain("236 pesos");
    // No debe incluir las frases del menú previas.
    expect(out).not.toContain("marca 1");
    expect(out).not.toContain("Consultar los saldos");
  });

  it("devuelve todo el saldo cuando no hay saldo retenido", () => {
    const out = extractBalanceText(
      "Tu saldo al día de hoy es de 10,000 pesos. Gracias por llamar.",
    );
    expect(out).toContain("Tu saldo al día de hoy");
    expect(out).toContain("10,000 pesos");
    expect(out).toContain("Gracias por llamar");
  });

  it("devuelve '' cuando no aparece el saldo", () => {
    expect(
      extractBalanceText(
        "Tu número de cuenta es inválido. Captura tu número de cuenta.",
      ),
    ).toBe("");
    expect(extractBalanceText("")).toBe("");
  });

  it("no confunde 'el saldo de tu cuenta' (menú) con el saldo real", () => {
    expect(extractBalanceText("Para escuchar el saldo de tu cuenta, marca 1.")).toBe(
      "",
    );
  });
});

describe("formatBalanceMessage", () => {
  const NOISY =
    "Tu saldo al día de hoy es de 46 1854 pesos y 84 centavos, " +
    "tu saldo retenido es de 236 pesos y 61 centavos " +
    "para escuchar nuevamente marca uno para contestar la encuesta marca 9.";

  it("extrae saldo disponible y retenido en formato limpio", () => {
    const out = formatBalanceMessage(NOISY);
    expect(out).toContain("💰");
    expect(out).toContain("$461,854.84");
    expect(out).toContain("🔒");
    expect(out).toContain("$236.61");
    expect(out).not.toContain("marca uno");
    expect(out).not.toContain("para escuchar");
  });

  it("omite saldo retenido si no aparece", () => {
    const out = formatBalanceMessage(
      "Tu saldo al día de hoy es de 63,877 pesos y 24 centavos.",
    );
    expect(out).toContain("💰");
    expect(out).toContain("$63,877.24");
    expect(out).not.toContain("🔒");
  });

  it.skip("punto como separador de miles español: '18.000 900 32' → $18,000", () => {
    const out = formatBalanceMessage(
      "Tu saldo al día de hoy es de 18.000 900 32 pesos y 32 centavos.",
    );
    expect(out).toContain("$18,000.32");
    expect(out).not.toContain("900");
  });

  it("corta el ruido del IVR antes de 'marca'", () => {
    const out = formatBalanceMessage(
      "Tu saldo al día de hoy es de 10,000 pesos y 50 centavos. " +
      "para escuchar nuevamente marca uno para contestar la encuesta marca 9.",
    );
    expect(out).not.toContain("marca");
    expect(out).not.toContain("encuesta");
  });

  it("formatea metadata RFC/nombre, tarjeta, retenido y fecha en México", () => {
    const out = formatBalanceMessage(NOISY, "5264246814080783/04/27/550", {
      name: "MARIA DE LA CRUZ DEL JEAN BELTRAN",
      rfc: "JEBC520503PZ4",
      age: "58",
      createdAt: new Date("2026-09-16T12:42:00.000Z"),
    });
    expect(out).toContain(
      "💳 5264246814080783|04|27|550\n" +
      "👤MARIA DE LA CRUZ DEL JEAN BELTRAN\n" +
      "🎂EDAD: 58 años\n" +
      "💰$461,854.84\n" +
      "RFC: JEBC520503PZ4",
    );
    expect(out).toContain("🔒$236.61");
    expect(out).toContain("🕑Fecha y hora de consulta:");
  });

  it("omite retenido cuando no existe en el formato enriquecido", () => {
    const out = formatBalanceMessage(
      "Tu saldo al día de hoy es de 5,000 pesos y 89 centavos.",
      "5264246814080783/04/27/550",
      { name: "MARIA", rfc: "JEBC520503PZ4", age: "58", createdAt: new Date("2026-09-16T12:42:00.000Z") },
    );
    expect(out).toContain("💰$5,000.89");
    expect(out).not.toContain("🔒");
  });

  it("agrega los datos autorizados de una coincidencia IONOS", () => {
    const out = formatBalanceMessage(
      "Tu saldo al día de hoy es de 5,000 pesos.",
      undefined,
      {
        name: "MARIA LOPEZ PEREZ",
        rfc: "LOPM900101ABC",
        person: {
          curp: "LOPM900101MDFPRR01",
          birthDate: "01/01/1990",
          age: 36,
          address: "REFORMA EXT 10, CENTRO, CUAUHTEMOC, CIUDAD DE MEXICO",
          postalCode: "06000",
        },
      },
    );
    expect(out).toContain("CURP: LOPM900101MDFPRR01");
    expect(out).toContain("📅FECHA DE NACIMIENTO: 01/01/1990 · 36 años");
    expect(out).toContain("🏠DOMICILIO: REFORMA EXT 10");
    expect(out).toContain("C.P.: 06000");
  });
});

describe("extractRetainedBalanceText", () => {
  it("extrae el saldo retenido cuando existe", () => {
    const out = extractRetainedBalanceText(FULL);
    expect(out).toContain("Tu saldo retenido");
    expect(out).toContain("236 pesos");
  });

  it("devuelve '' cuando no hay saldo retenido", () => {
    expect(
      extractRetainedBalanceText(
        "Tu saldo al día de hoy es de 10,000 pesos. Gracias.",
      ),
    ).toBe("");
  });

  it("devuelve '' para texto vacío", () => {
    expect(extractRetainedBalanceText("")).toBe("");
  });
});
