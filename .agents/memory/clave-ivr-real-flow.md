---
name: Flujo real del IVR de creación de clave (Banorte)
description: Orden y frases exactas del IVR de asignación de clave, confirmadas con una grabación real; guía la clasificación por voz y la detección de éxito.
---

Menú inicial del IVR (actual):
- "Obtener o cambiar tu clave de acceso a Banortel, marca 1. Para regresar, captura tu número de cuenta..."
- El bot debe enviar **1** como primer tono, luego la tarjeta de 16 dígitos. El
  prefijo antiguo ["2","1",tarjeta] quedó desfasado con el menú actual y
  desincronizaba la llamada desde el inicio.

Orden real observado en una grabación de creación ("asignación") de clave exitosa:
1. Tarjeta 16 díg (repite con "tu respuesta no fue recibida" si no marcás a tiempo)
2. (Opcional) reto de token celular — "Favor de ingresar el código que aparece"
3. Vencimiento MMAA
4. CVV (3 últimos del panel de firma)
5. **NIP de la tarjeta** — "Marca el NIP de tu tarjeta" (4 díg; el usuario lo pasa en el comando)
6. Fecha de nacimiento (ddmmaaaa) o Edad (varía por llamada)
7. Código postal (5 díg)
8. Nº de tarjetas de crédito Banorte de las que es titular
9. Tarjetas adicionales (1 sí / 2 no)
10. Compra en comercio físico últimos 5 días (1 sí / 2 no)
11. **Crédito automotriz vigente** (1 sí / 2 no) → se responde 2/2
12. Banco en línea / hipotecario (intermitentes, según llamada)
13. "…debe ser de seis dígitos. Marca tu número de clave" → enviar la clave nueva
14. "Para confirmar, vuelve a marcar tu nuevo número de clave" → reenviar
15. **"Tu clave ha sido creada exitosamente"** → éxito real

**Notas clave:**
- El orden se ve fijo/secuencial en la grabación, pero el diseño clasifica por voz
  (`classifyQuestion`) y funciona igual sea fijo o aleatorio (el pool varía por
  llamada). NO cambiar a orden fijo.
- Esta llamada NO pidió fecha de nacimiento, pero se MANTIENE en el comando/inputs
  por si otras llamadas la piden.
- **Trampa de clasificación:** "el NIP de tu tarjeta" contiene "tarjeta"; la regla
  de `nip` (`/\bnip\b|\bnid\b/`, Twilio a veces transcribe "nid") debe ir ANTES de
  la regla genérica `/tarjeta/`. Misma idea con `automotriz` antes de las genéricas.
- **Disparador de envío de clave:** `isSuccessPhrase` matchea "seis/6 dígitos",
  "no debe ser igual a la anterior", "nueva clave" y el imperativo
  "marca tu número de clave" (por si la transcripción no trae "seis dígitos").
- El disparador `/seis dígitos/` cubre tanto crear (asignación) como cambiar clave.
- La clave se manda dos veces idéntica (valor fijo), así que la confirmación no
  puede rechazarse por desajuste → marcar éxito optimista al reenviar es válido; no
  hace falta una fase "verify" extra.

**Regla de respuestas de opción (decisión del usuario, en OPTION_ANSWERS):**
- 1er intento: TODAS las preguntas de opción se contestan "2" (que es "no").
- 2do intento: igual "2", EXCEPTO las preguntas sobre tarjetas
  (`tarjetasCredito`, `otrasTarjetas`) que pasan a "1".
- Los datos personales/NIP se mandan tal cual una sola vez; si los rechazan, se
  siguen sin reintentar.

**Transferencia a humano = colgar:** si la contestadora anuncia transferencia a
asesor/operador/ejecutivo (`isTransferPhrase`), colgar de inmediato (el bot no
habla con personas). OJO: la detección se ignora en el paso 0 del prefijo porque
ahí la voz es el menú principal, que suele ofrecer "para hablar con un ejecutivo…"
sin ser una transferencia real.

**Bug de timing en captura de tarjeta (corregido):**
El prompt de captura tiene DOS frases: (1) "Captura tu número de cuenta…" y (2) "Para
regresar al menú anterior, marca asterisco." El colector DTMF abre solo tras ambas (~7 s).
El Gather adaptativo cortaba en la pausa entre frases → bot respondía con 0.5 s → dígitos
llegaban mientras el IVR aún hablaba frase 2 → no recibidos. Tres arreglos aplicados:
- Pausa de tarjeta cambiada de `w` (0.5 s) a `wwwwww` (3 s) en el handler de "card".
- `regresar.*menú.*anterior|marca\s+asterisco` → `classifyQuestion` retorna "card" (cola del prompt).
- Si "obtener/cambiar.*clave" + "marca (1|uno)" aparece en cuestionario → bot envía "wwwwwwww1"
  (4 s + "1") para re-navegar el menú en vez de quedarse escuchando sin responder.
