import { Router, type Request, type Response } from "express";

interface TurnEvent {
  seq: number;
  callSid: string;
  direction: string;
  speech: string;
  confidence: string;
  phase: string;
  clean: boolean;
  xml: string;
  at: string;
}

const MAX = 200;
const buffer: TurnEvent[] = [];
let seq = 0;

/** Guarda el turno en un anillo de los últimos MAX. */
export function publishTurn(ev: Omit<TurnEvent, "seq">): void {
  buffer.push({ ...ev, seq: ++seq });
  if (buffer.length > MAX) buffer.shift();
}

const guard = (req: Request, res: Response): boolean => {
  if (req.params["token"] !== process.env["INSPECT_TOKEN"]) {
    res.status(403).send("token invalido");
    return false;
  }
  return true;
};

export const inspectRouter = Router();

// 20 req/s: de sobra para mirar a mano, corta el barrido del token.
let ventanaSeg = 0;
let usosVentana = 0;
inspectRouter.use((_req, res, next): void => {
  const ahora = Math.floor(Date.now() / 1000);
  if (ahora !== ventanaSeg) {
    ventanaSeg = ahora;
    usosVentana = 0;
  }
  if (++usosVentana > 20) {
    res.status(429).send("demasiadas peticiones");
    return;
  }
  next();
});

inspectRouter.get("/inspect/:token/turns", (req, res) => {
  if (!guard(req, res)) return;
  const since = Number(req.query["since"] ?? 0) || 0;
  res.json(buffer.filter((t) => t.seq > since));
});

inspectRouter.get("/inspect/:token", (req, res) => {
  if (!guard(req, res)) return;
  res.type("html").send(`<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>inspector</title>
<style>
  body{font:13px/1.4 ui-monospace,monospace;background:#111;color:#ddd;margin:0;padding:8px}
  .t{border-left:3px solid #444;padding:6px 8px;margin:0 0 8px}
  .in{border-color:#2d7}.out{border-color:#a72}
  .m{color:#888;font-size:11px}
  .s{color:#6cf;font-weight:700}
  pre{white-space:pre-wrap;word-break:break-all;background:#1a1a1a;padding:6px;margin:4px 0 0;color:#9a9}
</style>
<div id="l">esperando...</div>
<script>
const l = document.getElementById("l");
const base = location.pathname + "/turns";
let last = 0;
async function tick() {
  try {
    const r = await fetch(base + "?since=" + last, {
      headers: { "ngrok-skip-browser-warning": "true" },
    });
    if (!r.ok) throw new Error(r.status);
    for (const t of await r.json()) {
      last = Math.max(last, t.seq);
      if (l.textContent === "esperando...") l.textContent = "";
      const d = document.createElement("div");
      d.className = "t " + (t.direction === "inbound" ? "in" : "out");
      d.innerHTML =
        '<div class="m">' + t.at.slice(11, 19) + " - " + t.phase + (t.clean === false ? ' HUECO' : '') + " - " + t.callSid.slice(-6) + "</div>" +
        '<div class="s">' + (t.speech || "(vacio)") + "</div>" +
        (t.confidence ? '<div class="m">conf ' + t.confidence + "</div>" : "") +
        "<pre>" + t.xml.replace(/</g, "&lt;") + "</pre>";
      l.prepend(d);
    }
  } catch {
    // reintenta en el siguiente ciclo
  }
}
setInterval(tick, 1200);
tick();
</script>`);
});
