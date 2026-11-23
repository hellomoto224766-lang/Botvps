import { describe, expect, it } from "vitest";
import {
  buildClavePrefix,
  buildClaveTwiml,
  classifyQuestion,
  initialClaveState,
  isSuccessPhrase,
  isTransferPhrase,
  MAX_QUESTION_CALLBACKS,
  type ClaveInputs,
  type ClaveState,
} from "./clave";
import { RANDOM_TOKEN_LENGTH, seededDigits } from "./twiml";

const INPUTS: ClaveInputs = {
  card: "1234567890123456",
  expiry: "0728",
  cvv: "123",
  nip: "1234",
  birthDate: "07151990",
  age: "34",
  postalCode: "06700",
  phone: "9991779789",
};

const ACTION = "https://example.com/api/twilio/twiml?t=tok";
const NEW_CLAVE = "240200";

/** Corre un callback del flujo de clave con estado y voz dados. */
function run(state: ClaveState | null, speech: string, includeToken = false) {
  return buildClaveTwiml({
    inputs: INPUTS,
    includeToken,
    newClave: NEW_CLAVE,
    speechResult: speech,
    actionBaseUrl: ACTION,
    seed: "tok",
    state,
  });
}

describe("classifyQuestion", () => {
  it("prioriza variantes específicas sobre las genéricas", () => {
    expect(classifyQuestion("¿Cuenta con crédito hipotecario?")).toBe(
      "hipotecario",
    );
    expect(classifyQuestion("¿Realizó otra compra?")).toBe("otraCompra");
    expect(classifyQuestion("¿Cuenta con otras tarjetas?")).toBe(
      "otrasTarjetas",
    );
    // Frase real del IVR: "¿Manejas tarjetas adicionales de plástico...?"
    expect(
      classifyQuestion(
        "¿Manejas tarjetas adicionales de plástico con el cual ingresaste?",
      ),
    ).toBe("otrasTarjetas");
    expect(classifyQuestion("¿Tiene tarjetas de crédito?")).toBe(
      "tarjetasCredito",
    );
    expect(classifyQuestion("¿Cuántas tarjetas de crédito cuenta?")).toBe(
      "cuantasTarjetas",
    );
  });

  it("no confunde el prompt del CVV ni los avisos del monólogo", () => {
    // El prompt del CVV menciona "número de tarjeta": NO debe ser cuantasTarjetas.
    expect(
      classifyQuestion(
        "En la parte posterior de la tarjeta, después del número de tarjeta, aparecen tres últimos números.",
      ),
    ).toBe("cvv");
    // Aviso del monólogo de asignación: no es una pregunta → no responder.
    expect(
      classifyQuestion("Te sugerimos tener a la mano tu tarjeta o plástico."),
    ).toBeNull();
    // La captura real de la tarjeta sí se reconoce.
    expect(
      classifyQuestion(
        "Captura tu número de cuenta, plástico, cliente o crédito.",
      ),
    ).toBe("card");
    // La pregunta de CANTIDAD real ("digite el número de tarjetas de crédito ...
    // de las que es titular") es cuantasTarjetas, no una sí/no.
    expect(
      classifyQuestion(
        "Por favor, digite el número de tarjetas de crédito Banorte de las que es titular.",
      ),
    ).toBe("cuantasTarjetas");
  });

  it("bloque combinado menú+tarjeta dispara 'card' cuando incluye el prompt de captura", () => {
    // El IVR combina el anuncio del menú con el prompt de tarjeta en un solo
    // bloque: "obtener o cambiar tu clave de acceso, marca 1. Captura tu número
    // de cuenta, plástico, cliente o crédito." No llega un callback limpio
    // posterior, así que "captura tu número de cuenta" es disparador suficiente.
    expect(
      classifyQuestion(
        "obtener o cambiar tu clave de acceso a Banorte marca uno captura tu número de cuenta plástico cliente o crédito",
      ),
    ).toBe("card");
    // Prompt limpio también clasifica como "card".
    expect(
      classifyQuestion("captura tu número de cuenta plástico cliente o crédito"),
    ).toBe("card");
    // Solo el anuncio del menú sin el prompt de captura → no es "card".
    expect(
      classifyQuestion(
        "obtener o cambiar tu clave de acceso a Banorte marca uno",
      ),
    ).toBeNull();
  });

  it("'para regresar al menú anterior' solo NO clasifica como 'card' (menú de navegación del IVR)", () => {
    // Esa frase aparece en menús de navegación DESPUÉS de que la tarjeta ya fue
    // enviada ("En este momento marca dos para regresar al menú anterior marca
    // asterisco") y no debe reenviar los dígitos. Si el IVR no recibió la tarjeta
    // volverá a pedir el prompt completo con "captura tu número de cuenta".
    expect(
      classifyQuestion("para regresar al menú anterior marca asterisco"),
    ).toBeNull();
    expect(
      classifyQuestion("En este momento marca dos para regresar al menú anterior marca asterisco"),
    ).toBeNull();
    expect(classifyQuestion("marca asterisco")).toBeNull();
    // El prompt COMPLETO de tarjeta sigue clasificando correctamente.
    expect(
      classifyQuestion("captura tu número de cuenta plástico cliente o crédito para regresar al menú anterior marca asterisco"),
    ).toBe("card");
  });

  it("clasifica vencimiento con 'año' solo (speech truncado por el IVR)", () => {
    // El reconocimiento a veces solo captura el final del prompt.
    expect(classifyQuestion("dos dígitos para el año")).toBe("vencimiento"); // 5 palabras ✓
    expect(classifyQuestion("Marca el año de tu tarjeta")).toBe("vencimiento"); // 6 palabras ✓
    // Con la frase completa sigue funcionando.
    expect(
      classifyQuestion(
        "Marca la fecha de vencimiento, dos dígitos para el mes y dos para el año",
      ),
    ).toBe("vencimiento");
  });

  it("fragmentos cortos de 'año' clasifican como vencimiento como en el bot de origen", () => {
    expect(classifyQuestion("para el año")).toBe("vencimiento");
    expect(classifyQuestion("el año")).toBe("vencimiento");
    expect(classifyQuestion("marca el año")).toBe("vencimiento");
    expect(classifyQuestion("dos dígitos para el año")).toBe("vencimiento");
  });

  it("clasifica datos personales y opciones simples", () => {
    expect(classifyQuestion("Ingrese su fecha de nacimiento")).toBe("fechaNac");
    expect(classifyQuestion("¿Cuál es su edad?")).toBe("edad");
    expect(classifyQuestion("Ingrese su código postal")).toBe("cp");
    expect(classifyQuestion("¿Ha hecho retiros?")).toBe("retiros");
    expect(classifyQuestion("¿Tiene banca por internet?")).toBe("banca");
    expect(classifyQuestion("¿Realizó una compra?")).toBe("compra");
  });

  it("nacimiento no se confunde con vencimiento aunque mencione 'mes' y 'año'", () => {
    // Prompt real del IVR (grabación): "Por favor, marca tu fecha de nacimiento,
    // dos dígitos para el día, dos dígitos para el mes y cuatro dígitos para el año."
    // Antes de este fix, el check de '\baño\b' lo clasificaba como "vencimiento"
    // porque nacimiento se evaluaba DESPUÉS de vencimiento.
    expect(
      classifyQuestion(
        "Por favor, marca tu fecha de nacimiento, dos dígitos para el día, dos dígitos para el mes y cuatro dígitos para el año.",
      ),
    ).toBe("fechaNac");
    // Frase corta con solo "nacimiento" sigue funcionando.
    expect(classifyQuestion("Marca tu fecha de nacimiento")).toBe("fechaNac");
    // Y sin "nacimiento", "año" solo sigue disparando vencimiento.
    expect(classifyQuestion("dos dígitos para el mes y dos dígitos para el año")).toBe(
      "vencimiento",
    );
  });

  it("clasifica NIP y crédito automotriz (frases reales del IVR)", () => {
    expect(classifyQuestion("Marca el NIP de tu tarjeta")).toBe("nip");
    expect(classifyQuestion("Marca el mip de tu tarjeta")).toBe("nip");
    expect(
      classifyQuestion("¿Tienes algún crédito automotriz vigente con Banorte?"),
    ).toBe("automotriz");
  });

  it("devuelve null con voz vacía o irreconocible", () => {
    expect(classifyQuestion("")).toBeNull();
    expect(classifyQuestion("   ")).toBeNull();
    expect(classifyQuestion("gracias por llamar")).toBeNull();
  });
});

describe("isSuccessPhrase", () => {
  it("detecta el mensaje que pide la clave nueva", () => {
    expect(
      isSuccessPhrase(
        "Su clave debe contar con 6 dígitos y no debe ser igual a la anterior",
      ),
    ).toBe(true);
    expect(isSuccessPhrase("¿Tiene tarjetas de crédito?")).toBe(false);
  });

  it("detecta el imperativo de asignación sin la frase de 6 dígitos", () => {
    expect(isSuccessPhrase("Marca tu número de clave de acceso")).toBe(true);
    expect(isSuccessPhrase("Marca tu clave")).toBe(true);
  });

  it("NO confunde el monólogo informativo del inicio con éxito", () => {
    // Esta frase aparece antes de pedir tarjeta/vencimiento — no es éxito.
    expect(
      isSuccessPhrase(
        "Le recordamos que su clave de acceso es la llave que le permite acceder a los servicios automatizados del Centro de Contacto",
      ),
    ).toBe(false);
  });

  it("sí detecta el aviso de restricciones (consecutivos)", () => {
    expect(
      isSuccessPhrase(
        "Le recordamos que su clave no puede tener más de 2 números consecutivos",
      ),
    ).toBe(true);
  });
});

describe("isTransferPhrase", () => {
  it("detecta transferencia a un humano", () => {
    expect(
      isTransferPhrase("Su llamada será transferida con un asesor"),
    ).toBe(true);
    expect(isTransferPhrase("Le transferimos con un ejecutivo")).toBe(true);
    expect(
      isTransferPhrase("Lo comunicamos con una operadora, un momento"),
    ).toBe(true);
  });

  it("no confunde el menú ni el cuestionario con una transferencia", () => {
    expect(isTransferPhrase("¿Tiene tarjetas de crédito?")).toBe(false);
    expect(isTransferPhrase("Marca tu número de clave de acceso")).toBe(false);
    expect(isTransferPhrase("")).toBe(false);
  });
});

describe("buildClavePrefix", () => {
  it("navega el menú (2 → 1) sin incluir la tarjeta", () => {
    const { responses, ignoreInvalid } = buildClavePrefix(INPUTS);
    expect(responses).toEqual(["2", "1"]);
    expect([...ignoreInvalid]).toEqual([]);
  });
});

describe("buildClaveTwiml — prefijo", () => {
  it("greeting escucha y pasa a prefix", () => {
    const r = run(null, "");
    expect(r.xml).toContain("<Gather");
    expect(r.state.phase).toBe("prefix");
    expect(r.state.prefixStep).toBe(0);
    expect(r.finished).toBe(false);
  });

  it("prefix envía el primer tono (2) y avanza", () => {
    const start = { ...initialClaveState(), phase: "prefix" as const };
    const r = run(start, "Bienvenido, marque una opción");
    expect(r.xml).toContain('digits="w2"');
    expect(r.state.prefixStep).toBe(1);
  });

  it("el menú inicial que ofrece un ejecutivo NO se toma como transferencia", () => {
    const start = { ...initialClaveState(), phase: "prefix" as const };
    const r = run(
      start,
      "Para hablar con un ejecutivo marque 9. Para asignar clave marque 1",
    );
    expect(r.xml).not.toContain("<Hangup");
    expect(r.xml).toContain('digits="w2"');
    expect(r.state.prefixStep).toBe(1);
  });

  it("cuelga si la contestadora dice 'inválido' durante el prefijo (menú)", () => {
    const atMenu = { ...initialClaveState(), phase: "prefix" as const, prefixStep: 1 };
    const r = run(atMenu, "El dato ingresado es inválido");
    expect(r.xml).toContain("<Hangup");
    expect(r.finished).toBe(true);
    expect(r.state.succeeded).toBe(false);
    expect(r.state.failReason).toBe("invalid_prefix_response");
  });

  it("tras enviar el '1' (último paso del prefijo) pasa a questionnaire", () => {
    // El prefijo ya no incluye la tarjeta: el cuestionario la envía cuando el
    // IVR la pide explícitamente.
    const atLast = { ...initialClaveState(), phase: "prefix" as const, prefixStep: 1 };
    const r = run(atLast, "obtener o cambiar tu clave, marca uno");
    expect(r.xml).toContain('digits="w1"');
    expect(r.state.phase).toBe("questionnaire");
  });
});

describe("buildClaveTwiml — cuestionario", () => {
  const inQuestionnaire = (
    attempts: Record<string, number> = {},
    qcount = 0,
  ): ClaveState => ({
    phase: "questionnaire",
    prefixStep: 99,
    attempts,
    qcount,
    succeeded: false,
    tokenDancing: false,
  });

  it("retiros es cantidad: responde 0 en ambos intentos", () => {
    const r = run(
      inQuestionnaire(),
      "¿Cuántos retiros ha hecho en los últimos 5 días?",
    );
    expect(r.xml).toContain('digits="ww0"');
    expect(r.state.attempts["retiros"]).toBe(1);
    const second = run(
      inQuestionnaire({ retiros: 1 }),
      "¿Cuántos retiros ha hecho en los últimos 5 días?",
    );
    expect(second.xml).toContain('digits="ww0"');
  });

  it("cuántas tarjetas: repite 0 si el IVR vuelve a preguntar", () => {
    const first = run(inQuestionnaire(), "¿Cuántas tarjetas de crédito cuenta?");
    expect(first.xml).toContain('digits="ww0"');
    expect(first.state.attempts["cuantasTarjetas"]).toBe(1);
    const second = run(
      inQuestionnaire({ cuantasTarjetas: 1 }),
      "¿Cuántas tarjetas de crédito cuenta?",
    );
    expect(second.xml).toContain('digits="ww0"');
  });

  it("tarjetas de crédito: repite 2 si el IVR vuelve a preguntar", () => {
    const first = run(
      inQuestionnaire(),
      "¿Tiene tarjetas de crédito? Para sí, marca 1. Para no, marca 2.",
    );
    expect(first.xml).toContain('digits="ww2"');
    const second = run(
      inQuestionnaire({ tarjetasCredito: 1 }),
      "¿Tiene tarjetas de crédito? Para sí, marca 1. Para no, marca 2.",
    );
    expect(second.xml).toContain('digits="ww2"');
    expect(second.state.attempts["tarjetasCredito"]).toBe(2);
  });

  it("otras tarjetas: repite 2; combo fijo override sigue funcionando", () => {
    const first = run(
      inQuestionnaire(),
      "¿Cuenta con otras tarjetas? Para sí, marca 1. Para no, marca 2.",
    );
    expect(first.xml).toContain('digits="wwww2"');
    const second = run(
      inQuestionnaire({ otrasTarjetas: 1 }),
      "¿Cuenta con otras tarjetas? Para sí, marca 1. Para no, marca 2.",
    );
    expect(second.xml).toContain('digits="wwww2"');
    expect(second.state.attempts["otrasTarjetas"]).toBe(2);

    // Con combo (llamada de reintento): usa el valor fijo del combo en ambos intentos
    const withCombo0 = run(
      { ...inQuestionnaire(), combo: { otrasTarjetas: "2" } } as Parameters<typeof run>[0],
      "¿Cuenta con otras tarjetas? Para sí, marca 1. Para no, marca 2.",
    );
    expect(withCombo0.xml).toContain('digits="wwww2"');
    const withCombo0_2nd = run(
      { ...inQuestionnaire({ otrasTarjetas: 1 }), combo: { otrasTarjetas: "2" } } as Parameters<typeof run>[0],
      "¿Cuenta con otras tarjetas? Para sí, marca 1. Para no, marca 2.",
    );
    expect(withCombo0_2nd.xml).toContain('digits="wwww2"');
  });

  it("otras tarjetas: también clasifica la frase real del IVR con 'adicionales'", () => {
    // "¿Manejas tarjetas adicionales de plástico con el cual ingresaste?
    //  Si tienes otras tarjetas, marca 1. Si no tienes otras tarjetas, marca 2."
    const first = run(
      inQuestionnaire(),
      "¿Manejas tarjetas adicionales de plástico con el cual ingresaste? Si tienes otras tarjetas, marca 1. Si no tienes otras tarjetas, marca 2.",
    );
    expect(first.xml).toContain('digits="wwww2"');
    const second = run(
      inQuestionnaire({ otrasTarjetas: 1 }),
      "¿Manejas tarjetas adicionales de plástico con el cual ingresaste? Si tienes otras tarjetas, marca 1. Si no tienes otras tarjetas, marca 2.",
    );
    expect(second.xml).toContain('digits="wwww2"');
  });

  it("2 intentos por llamada: al 3º ask de la misma pregunta, cuelga", () => {
    const r = run(
      inQuestionnaire({ tarjetasCredito: 2 }),
      "¿Tiene tarjetas de crédito?",
    );
    expect(r.xml).toContain("<Hangup");
    expect(r.state.succeeded).toBe(false);
    expect(r.finished).toBe(true);
    expect(r.state.failReason).toBe("question_attempts_exhausted");
  });

  it("banca depende del token (1 con banca en línea, 2 sin banca)", () => {
    // Con token (banca en línea): responde "1".
    expect(
      run(
        inQuestionnaire(),
        "¿Cuentas con el servicio de banco en línea? Para sí, marca 1. Para no, marca 2.",
        true,
      ).xml,
    ).toContain('digits="ww1"');
    // Sin token (sin banca en línea): responde "2".
    expect(
      run(
        inQuestionnaire(),
        "¿Cuentas con el servicio de banco en línea? Para sí, marca 1. Para no, marca 2.",
        false,
      ).xml,
    ).toContain('digits="ww2"');
  });

  it("datos personales: responde hasta 3 veces y cuelga al cuarto rechazo", () => {
    const first = run(inQuestionnaire(), "Ingrese su fecha de nacimiento");
    expect(first.xml).toContain(`digits="w${INPUTS.birthDate}"`);
    expect(first.state.attempts["fechaNac"]).toBe(1);
    // Segundo intento (IVR rechazó el dato y lo pide de nuevo): vuelve a enviar.
    const second = run(
      inQuestionnaire({ fechaNac: 1 }),
      "Ingrese su fecha de nacimiento",
    );
    expect(second.xml).toContain(`digits="w${INPUTS.birthDate}"`);
    expect(second.state.attempts["fechaNac"]).toBe(2);
    // Tercer intento: el bot de origen vuelve a enviar el mismo dato.
    const third = run(
      inQuestionnaire({ fechaNac: 2 }),
      "Ingrese su fecha de nacimiento",
    );
    expect(third.xml).toContain(`digits="w${INPUTS.birthDate}"`);
    expect(third.state.attempts["fechaNac"]).toBe(3);
    const fourth = run(
      inQuestionnaire({ fechaNac: 3 }),
      "Ingrese su fecha de nacimiento",
    );
    expect(fourth.finished).toBe(true);
    expect(fourth.state.succeeded).toBe(false);
  });

  it("NIP: responde hasta 3 veces (dato personal)", () => {
    const r = run(inQuestionnaire(), "Marca el NIP de tu tarjeta");
    expect(r.xml).toContain(`digits="w${INPUTS.nip}"`);
    expect(r.state.attempts["nip"]).toBe(1);
    const r2 = run(inQuestionnaire({ nip: 1 }), "Marca el NIP de tu tarjeta");
    expect(r2.xml).toContain(`digits="w${INPUTS.nip}"`);
    expect(r2.state.attempts["nip"]).toBe(2);
  });

  it("retry tras rechazo global: responde edad, CP y teléfono de nuevo", () => {
    // La edad se recalcula en tiempo real desde birthDate (no desde INPUTS.age
    // que puede ser stale). Calculamos el valor esperado igual que personalValue.
    function computeAge(birthDate: string): string {
      const dd = Number(birthDate.slice(0, 2));
      const mm = Number(birthDate.slice(2, 4));
      const yyyy = Number(birthDate.slice(4, 8));
      const now = new Date();
      let age = now.getFullYear() - yyyy;
      if (now.getMonth() + 1 < mm || (now.getMonth() + 1 === mm && now.getDate() < dd)) age--;
      return String(Math.max(0, age)).padStart(2, "0");
    }
    const expectedAge = computeAge(INPUTS.birthDate);

    // El IVR dice "la información no es correcta" y vuelve a preguntar desde edad.
    // El bot debe responder aunque ya haya intentado cada dato una vez.
    const ageRetry = run(inQuestionnaire({ edad: 1 }), "¿Cuál es tu edad al día de hoy?");
    expect(ageRetry.xml).toContain(`digits="w${expectedAge}"`);
    expect(ageRetry.state.attempts["edad"]).toBe(2);

    const phoneRetry = run(inQuestionnaire({ telefono: 1 }), "Marca el número telefónico que registraste a 10 dígitos");
    expect(phoneRetry.xml).toContain(`digits="w${INPUTS.phone}"`);
    expect(phoneRetry.state.attempts["telefono"]).toBe(2);

    const cpRetry = run(inQuestionnaire({ cp: 1 }), "Marca tu código postal");
    expect(cpRetry.xml).toContain(`digits="w${INPUTS.postalCode}"`);
    expect(cpRetry.state.attempts["cp"]).toBe(2);
  });

  it("crédito automotriz: responde 2 (no) en ambos intentos", () => {
    const first = run(
      inQuestionnaire(),
      "¿Tienes algún crédito automotriz vigente con Banorte? Para sí, marca 1. Para no, marca 2.",
    );
    expect(first.xml).toContain('digits="ww2"');
    const second = run(
      inQuestionnaire({ automotriz: 1 }),
      "¿Tienes algún crédito automotriz vigente con Banorte? Para sí, marca 1. Para no, marca 2.",
    );
    expect(second.xml).toContain('digits="ww2"');
    expect(second.state.attempts["automotriz"]).toBe(2);
  });

  it("preguntas sí/no: pausa larga si aún no se oyó la coletilla, corta si ya", () => {
    // La escucha adaptativa cortó en el "?": todavía no hay coletilla de opciones
    // → pausa larga para que el tono caiga DESPUÉS de "para sí/para no".
    const early = run(
      inQuestionnaire(),
      "¿En los últimos cinco días realizaste alguna compra en comercio físico?",
    );
    expect(early.xml).toMatch(/digits="w{4,}2"/);
    // Ya se oyó el prompt completo con las opciones → pausa corta (colector listo).
    const full = run(
      inQuestionnaire(),
      "¿En los últimos cinco días realizaste alguna compra en comercio físico? Para sí, marca 1. Para no, marca 2.",
    );
    expect(full.xml).toContain('digits="ww2"');
  });

  it("usa pausa corta cuando Twilio transcribe las opciones con palabras", () => {
    const spokenNumbers = run(
      inQuestionnaire(),
      "¿Realizaste alguna compra? Para sí marca uno, para no marca dos.",
    );
    expect(spokenNumbers.xml).toContain('digits="ww2"');

    const phoneticSi = run(
      inQuestionnaire(),
      "¿Realizaste alguna compra? Para así marca uno, para no marca dos.",
    );
    expect(phoneticSi.xml).toContain('digits="ww2"');
  });

  it("reto de token: marca 2, envía dos tokens falsos y espera hasta oír vencimiento", () => {
    // 1er prompt del token → marca 2, activa tokenDancing.
    const first = run(
      inQuestionnaire(),
      "Para capturar tu token celular marca 2",
    );
    expect(first.xml).toContain('<Play digits="w2"');
    expect(first.finished).toBe(false);
    expect(first.state.attempts["token"]).toBe(1);
    expect(first.state.tokenDancing).toBe(true);

    // Primer rechazo → manda el primer token falso de seis dígitos.
    const dancing = {
      ...inQuestionnaire({ token: 1 }),
      tokenDancing: true,
      tokenDancingCount: 0,
    };
    const second = run(dancing, "Captura el token celular");
    const firstFake = seededDigits("tok", 3, RANDOM_TOKEN_LENGTH);
    expect(second.xml).toContain(`digits="w${firstFake}"`);
    expect(second.state.tokenDancing).toBe(true);
    expect(second.state.tokenDancingCount).toBe(1);

    // Segundo rechazo → manda el segundo token falso.
    const third = run(second.state, "El número es inválido, intenta de nuevo");
    const secondFake = seededDigits("tok", 4, RANDOM_TOKEN_LENGTH);
    expect(third.xml).toContain(`digits="w${secondFake}"`);
    expect(third.state.tokenDancingCount).toBe(2);

    // Tras dos valores no manda más DTMF; solo espera que el IVR avance.
    const waiting = run(third.state, "No podemos continuar sin una respuesta válida");
    expect(waiting.xml).not.toContain("<Play");
    expect(waiting.state.tokenDancing).toBe(true);

    // IVR pide vencimiento con una cola adicional → sale y envía MMAA.
    const expiry = run(
      waiting.state,
      "Marca el mes y año de vencimiento de tu tarjeta y después espera",
    );
    expect(expiry.xml).toContain(`digits="ww${INPUTS.expiry}"`);
    expect(expiry.state.tokenDancing).toBe(false);
    expect(expiry.state.attempts["vencimiento"]).toBe(1);
    expect(expiry.finished).toBe(false);
  });

  it("vencimiento y CVV se responden por lo que dice el IVR (cualquier orden)", () => {
    const venc = run(
      inQuestionnaire(),
      "Marca la fecha de vencimiento de tu tarjeta, dos dígitos mes y dos año",
    );
    expect(venc.xml).toContain(`digits="ww${INPUTS.expiry}"`);
    expect(venc.state.attempts["vencimiento"]).toBe(1);
    const cvv = run(
      inQuestionnaire(),
      "En la parte posterior de la tarjeta, marca los tres últimos números",
    );
    expect(cvv.xml).toContain(`digits="ww${INPUTS.cvv}"`);
    expect(cvv.state.attempts["cvv"]).toBe(1);
  });

  it("reenvía el vencimiento con la pausa corta original", () => {
    const result = run(
      inQuestionnaire({ vencimiento: 1 }),
      "La información no es correcta, marca la fecha de vencimiento dos dígitos para el mes y dos para el año",
    );
    expect(result.xml).toContain(`digits="ww${INPUTS.expiry}"`);
    expect(result.state.attempts["vencimiento"]).toBe(2);
  });

  it("una mención suelta de 'token' (sin ser el reto) no dispara el 2", () => {
    const r = run(inQuestionnaire(), "Tu token fue usado recientemente");
    expect(r.xml).not.toContain("<Play");
    expect(r.xml).toContain("<Gather");
    // No arranca la secuencia: el contador sigue en 0.
    expect(r.state.attempts["token"] ?? 0).toBe(0);
  });

  it("teléfono registrado: responde el número de 10 dígitos una vez", () => {
    const r = run(
      inQuestionnaire(),
      "Marca el número telefónico que registraste, a diez dígitos",
    );
    expect(r.xml).toContain(`digits="w${INPUTS.phone}"`);
  });

  it("primera solicitud de la tarjeta: restaura la pausa funcional de 3 segundos", () => {
    const r = run(
      inQuestionnaire(),
      "Captura tu número de cuenta, plástico o cliente",
    );
    expect(r.xml).toContain(`digits="wwwwww${INPUTS.card}"`);
    expect(r.state.attempts["card"]).toBe(1);
  });

  it("segunda solicitud de la tarjeta: reenvía una vez por posible fallo de timing", () => {
    const r = run(
      inQuestionnaire({ card: 1 }),
      "Captura tu número de cuenta, plástico o cliente",
    );
    expect(r.xml).toContain(`digits="wwwwww${INPUTS.card}"`);
    expect(r.state.attempts["card"]).toBe(2);
    expect(r.finished).toBe(false);
  });

  it("tercera solicitud de la tarjeta: hace el tercer y último envío", () => {
    const r = run(
      inQuestionnaire({ card: 2 }),
      "Captura tu número de cuenta, plástico o cliente",
    );
    expect(r.xml).toContain(`digits="wwwwww${INPUTS.card}"`);
    expect(r.state.attempts["card"]).toBe(3);
    expect(r.finished).toBe(false);
  });

  it("cuelga si el IVR rechaza el vencimiento 3 veces (tarjeta mala)", () => {
    const r = run(
      inQuestionnaire({ vencimiento: 3 }),
      "Marca la fecha de vencimiento de tu tarjeta",
    );
    expect(r.xml).toContain("<Hangup");
    expect(r.finished).toBe(true);
    expect(r.state.succeeded).toBe(false);
  });

  it("cuelga si el IVR rechaza la tarjeta 3 veces (tarjeta mala)", () => {
    const r = run(
      inQuestionnaire({ card: 3 }),
      "El número es inválido, captura tu número de cuenta o plástico",
    );
    expect(r.xml).toContain("<Hangup");
    expect(r.finished).toBe(true);
    expect(r.state.succeeded).toBe(false);
  });

  it("frase de transferencia a un humano → cuelga y falla", () => {
    const r = run(inQuestionnaire(), "Su llamada será transferida con un asesor");
    expect(r.xml).toContain("<Hangup");
    expect(r.finished).toBe(true);
    expect(r.state.succeeded).toBe(false);
  });

  it("voz irreconocible → sigue escuchando sin responder", () => {
    const r = run(inQuestionnaire(), "un momento por favor");
    expect(r.xml).not.toContain("<Play");
    expect(r.xml).toContain("<Gather");
  });

  it("frase de éxito → marca 2 + pausa 2s + clave y pasa a confirm", () => {
    const r = run(
      inQuestionnaire(),
      "Su clave debe contar con 6 dígitos y no debe ser igual a la anterior",
    );
    // El bot manda "2" para iniciar captura, 2 s de pausa (wwww) y luego la clave.
    expect(r.xml).toContain(`digits="2wwww${NEW_CLAVE}"`);
    expect(r.state.phase).toBe("confirm");
    expect(r.finished).toBe(false);
  });

  it("cuelga y falla si se supera el tope de callbacks", () => {
    const r = run(
      inQuestionnaire({}, MAX_QUESTION_CALLBACKS),
      "¿Ha realizado retiros?",
    );
    expect(r.xml).toContain("<Hangup");
    expect(r.state.succeeded).toBe(false);
    expect(r.finished).toBe(true);
    expect(r.state.failReason).toBe("questionnaire_limit");
  });
});

describe("buildClaveTwiml — confirmación", () => {
  it("confirm reingresa la clave y pasa a verify (no cuelga todavía)", () => {
    const confirm: ClaveState = {
      phase: "confirm",
      prefixStep: 99,
      attempts: {},
      qcount: 5,
      succeeded: false,
      tokenDancing: false,
    };
    const r = run(confirm, "Confirme su nueva clave");
    expect(r.xml).toContain(`digits="w${NEW_CLAVE}"`);
    // No cuelga: espera la confirmación real del IVR.
    expect(r.xml).not.toContain("<Hangup");
    expect(r.justSucceeded).toBe(false);
    expect(r.finished).toBe(false);
    expect(r.state.phase).toBe("verify");
  });

  it("verify con frase de éxito del IVR → cuelga y marca éxito", () => {
    const verify: ClaveState = {
      phase: "verify",
      prefixStep: 99,
      attempts: {},
      qcount: 5,
      succeeded: false,
      tokenDancing: false,
    };
    const r = run(verify, "Tu clave ha sido creada exitosamente.");
    expect(r.xml).toContain("<Hangup");
    expect(r.justSucceeded).toBe(true);
    expect(r.state.succeeded).toBe(true);
    expect(r.state.phase).toBe("done");
  });

  it("verify con respuesta inválida del IVR → cuelga sin éxito", () => {
    const verify: ClaveState = {
      phase: "verify",
      prefixStep: 99,
      attempts: {},
      qcount: 5,
      succeeded: false,
      tokenDancing: false,
    };
    const r = run(verify, "La información no es correcta.");
    expect(r.xml).toContain("<Hangup");
    expect(r.justSucceeded).toBe(false);
    expect(r.state.succeeded).toBe(false);
  });
});
