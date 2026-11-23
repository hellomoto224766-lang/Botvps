---
name: IVR call flow timing strategy (adaptive vs fixed)
description: History and current strategy for how the Twilio IVR-tester paces its DTMF responses.
---

The Telegram-driven Twilio IVR tester dials a DTMF script (order:
`3` → account number → optional token `2,2,2` → access code → `1` → `1` → record
→ hang up). The open question has always been HOW to pace each response.

**Current strategy: ADAPTIVE speech detection plus prompt-specific DTMF lead
times.** Each step waits for the IVR through speech Gather callbacks; this is not
a fixed-duration script. Once the expected prompt is classified, preserve the
known-good lead times from the working original: 3 seconds before the card, 1
second before expiry/CVV, and 2 seconds for the "otras tarjetas" response.
Spoken option cues ("marca uno/dos") and the common ASR error "para así" mean
the options have already been read, so use the short option delay.

**Why this (reversal):** An earlier fixed-timing version (fixed `<Pause>`
lengths, no detection) mis-timed responses and the IVR rejected input. The user
first rejected adaptive, then — after fixed timing still failed — explicitly
asked to go adaptive: "adaptarla a los tiempos de la otra contestadora, dejar
que termine de hablar para dar respuesta" and "si dice inválido después del
número, cuelga." So: current requirement is adaptive + hang-up-on-invalid. Do
NOT revert to fixed timing unless the user asks again.

**"No es correcta" / "no fue recibida" con datos correctos puede ser
clasificación O timing.** Primero verifique la clasificación con la frase literal
del IVR; después compare el lead DTMF con los valores conocidos anteriores. No
reemplace la estrategia adaptativa con pausas fijas globales y no reduzca todos
los leads a una pausa mínima: esa reducción hizo que el IVR perdiera tarjeta,
vencimiento y CVV, rompiendo tanto generación de clave como el saldo encadenado.

**Inter-digit merge gotcha (still true):** the `3` (menu key) and the account
number must not land in the same IVR input buffer, or the IVR sees 17 digits and
says "número de cuenta inválido." Adaptive spacing (waiting for the "captura tu
número" prompt to finish) separates them naturally. So an "invalid account
number" can be a timing/merge symptom, not a wrong number.

**A numeric `speechTimeout` is not a hard guarantee the Gather waits that long
— real call confirmed it can still end on a mid-sentence pause.** Even with
`speechTimeout: 2.5` on the listen right after the "3" (meant to survive the
short pause after "Buenas noches."/"Buenos días." before the IVR continues
with "Captura tu número de cuenta..."), a real call's `SpeechResult` came back
as just `"noche"` — Twilio/Google's ASR endpointing can finalize an utterance
on other cues, not strictly N seconds of trailing silence. Treating "not an
explicit rejection pattern" as "prompt finished, safe to send the account
number" sent the card while the IVR's digit collector for the account number
wasn't actually open yet, producing the exact same "número de cuenta
inválido" merge symptom with a genuinely CORRECT card. Fixed by adding a
positive check (`isGreetingFragment` in `twilio/twiml.ts`) for "the whole
SpeechResult is just a greeting word" and, in that case, re-arming the same
Gather for the same step (`buildRelistenTwiml`, no `<Play>`) instead of
advancing — capped at a few attempts to avoid an infinite loop.

**How to apply:** when a `SpeechResult` classifier only checks for known BAD
patterns (invalid/not-received) and treats everything else as "good, advance,"
a truncated/partial ASR result silently passes as good. For any listen where
the expected prompt is known and has a recognizable non-greeting/non-trivial
payload, prefer a positive "is this actually the expected content" check (or
at minimum reject known-partial fragments) over a purely negative
bad-pattern check — silence + numeric timeout alone will not reliably avoid
early cutoffs.

**Recording the balance — record the WHOLE call, extract afterward.** Do NOT
try to capture only the balance with a `<Record>` verb at the "final" step:
(a) different accounts have different menu depths (some need one "1", some two)
so there is no fixed final step; (b) `<Gather>` DISCARDS its captured audio if
the far end hangs up (which the IVR does right after dictating the balance), so
a gather-then-record flow loses the balance. Instead keep `record:true` on
`calls.create` (full-call recording survives hangups and any menu depth), then
post-process: slice the transcription from `/\btu\s+saldo\b/i` to the end for
the balance TEXT, and trim the mp3 to the tail with `ffmpeg silencedetect`
(last `silence_end` leaving ≥3s, fallback last ~22s) for the balance AUDIO.

**Why:** the `<Record>`-only version returned nothing for the user — calls
ended at the first "1" and the record step was never reached. Full-call
recording is the proven capture path.

**Token sub-flow (when IVR asks for a token):** press `2`, enter a random
6-digit number TWICE (both rejected on purpose), wait for "no podemos continuar
sin una respuesta válida", then the IVR re-prompts and you enter the access code.
Two gotchas: (1) the hangup-on-"inválido" guard MUST be suppressed during these
token-retry steps or the call dies before the access code — the IVR says
"inválido" deliberately here; (2) the random digits must be DETERMINISTIC per
call (seed = the per-call callback token + step index), because Twilio can
retry/duplicate a TwiML callback and a fresh `Math.random()` would emit
different digits for the same step across retries.

**Transcription proxy limits:** the Replit AI-integrations OpenAI proxy only
supports `gpt-4o-mini-transcribe` with `response_format: json` — NO `whisper-1`,
NO `verbose_json`, NO timestamp granularities. That is why audio trimming relies
on `ffmpeg silencedetect` heuristics, not word/segment timestamps.

**How to apply:**
- Pacing lives in `twilio/twiml.ts` (`buildStepTwiml`, `buildResponses`,
  `LISTEN` constants). The route (`routes/twilio.ts`) drives the step machine via
  `?step=N` + Twilio's `SpeechResult`; `/twiml` must accept both GET (initial)
  and POST (Gather callbacks).
- Balance extraction lives in `services/balance.ts`
  (`extractBalanceText`, `trimBalanceAudio`); ffmpeg is available in the env.
- `call_logs.detection_path` is legacy/unused; leave it unless a migration is
  explicitly requested.
