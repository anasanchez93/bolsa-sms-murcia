// Recibe los mensajes del grupo de Telegram (webhook del bot) y guarda solo los datos del contrato:
// área, ámbito, tipo, categoría y puntos. Nunca guarda quién escribe.
import { createClient } from "npm:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const SELF = `${Deno.env.get("SUPABASE_URL")}/functions/v1/bolsa-sms-telegram`;

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

const ROM: Record<string, number> = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9 };
// Pueblos y hospitales que identifican un área de salud
const LUGARES: [RegExp, number][] = [
  [/arrixaca|murcia oeste|alcantarilla|mula\b|alhama|librilla/, 1],
  [/cartagena|santa lucia|santa maria del rosell|rosell|mazarron|la union|fuente alamo/, 2],
  [/lorca|rafael mendez|aguilas|puerto lumbreras|totana|aledo/, 3],
  [/noroeste|caravaca|cehegin|calasparra|moratalla|bullas/, 4],
  [/altiplano|yecla|jumilla/, 5],
  [/vega media|morales meseguer|molina|las torres de cotillas|archena|alguazas/, 6],
  [/murcia este|reina sofia|beniel|santomera|alquerias/, 7],
  [/mar menor|los arcos|san javier|san pedro del pinatar|torre pacheco|los alcazares/, 8],
  [/vega alta|cieza|abaran|blanca/, 9],
];

// Plantilla del grupo:
//   Categoría: Enfermería. / Puntos: 49 y pico / Área: 1 / Ámbito (AP, AE, SUAP, RA): AP
//   Duración contrato: 9 al 10 / Hora de la llamada: 12:47 / Aceptado o rechazado: aceptado
function campo(t: string, etiqueta: string) {
  const m = t.match(new RegExp(`(?:^|\\n)\\s*[-•*]?\\s*${etiqueta}[a-z]*\\.?\\s*(?:\\([^)\\n]*\\))?(?:[^:\\n\\d]{0,25}:|\\s)\\s*([^\\n]*)`));
  return m ? m[1].trim().replace(/[.\s]+$/, "") : null;
}
const AMB_TXT = (v: string) => {
  if (/\bsuap\b|urgencias? (de )?(atencion )?primaria|\bpac\b/.test(v)) return "SUAP";
  if (/salud mental|\bsm\b/.test(v)) return "SM";
  if (/\bap\b|primaria|centro de salud|consultorio|\bcs\b/.test(v)) return "AP";
  if (/\bae\b|hospital|especializada|\buci\b|urgencias|planta|pediatr|quirofano|neonat|reanim|paritorio|\bevo\b|consultas/.test(v)) return "AE";
  if (/\bra\b|resto|carm/.test(v)) return "RA";
  return null;
};
function categoriaDe(t: string) {
  if (/matrona/.test(t)) return "Matronas";
  if (/familiar y comunitaria|efyc|eir familiar|comunitaria/.test(t)) return "Enfermeros especialistas en enfermería familiar y comunitaria";
  if (/pediatri/.test(t)) return "Enfermeros especialistas en pediatría";
  if (/salud mental/.test(t)) return "Enfermeros especialistas en salud mental";
  if (/del trabajo/.test(t)) return "Enfermería del trabajo";
  if (/\btcae\b|auxiliar|celador|administrativ|\btes\b|fisio|tecnico/.test(t)) return "otra";
  if (/enfermer/.test(t)) return "Enfermería";
  return null;
}
function parsePlantilla(t: string) {
  const vP = campo(t, "puntos?"), vA = campo(t, "area"), vAm = campo(t, "ambito");
  if (vP == null || (vA == null && vAm == null)) return null;
  const mP = vP.match(/(\d{1,3}(?:\s*[.,'’´`]\s*\d{1,3})?)/);
  if (!mP) return null;
  let puntos = parseFloat(mP[1].replace(/\s/g, "").replace(/[.,'’´`]/, "."));
  if (/^\D*\d{1,3}\s*y medio/.test(vP) && Number.isInteger(puntos)) puntos += 0.5;
  if (!(puntos > 0 && puntos < 400)) return null;
  const aproximado = /pico|con algo|y algo|aprox|mas o menos|\bsobre\b|casi|alrededor|y poco|\?|~/.test(vP);
  const areas = new Set<number>();
  if (vA) {
    for (const m of vA.matchAll(/\b(\d{1,2}|ix|viii|vii|vi|iv|v|iii|ii|i)\b/g)) { const n = /^\d/.test(m[1]) ? +m[1] : ROM[m[1]]; if (n >= 1 && n <= 9) areas.add(n); }
    if (!areas.size) for (const [re, n] of LUGARES) if (re.test(vA)) areas.add(n);
  }
  if (!areas.size && vAm) for (const [re, n] of LUGARES) if (re.test(vAm)) areas.add(n);
  const ambito = vAm ? AMB_TXT(vAm) : null;
  const vC = campo(t, "categoria"), vD = campo(t, "duracion"), vH = campo(t, "hora"), vR = campo(t, "aceptad");
  const tipoTxt = (vD ?? "") + " " + (campo(t, "tipo") ?? "");
  const mT = tipoTxt.match(/\b(stm|stc|evm|evc|rfc|rfm|ctp|vac|cld|onm)\b/);
  const tipo = mT ? mT[1].toUpperCase() : /vacante|interin/.test(tipoTxt) ? "VAC" : /larga/.test(tipoTxt) ? "CLD" : null;
  return {
    puntos, aproximado, areas: areas.size ? [...areas] : null, ambito, tipo,
    categoria: vC ? categoriaDe(vC) : null,
    duracion: vD || null, hora_llamada: vH?.match(/\d{1,2}[:.h]\d{2}/)?.[0]?.replace(/[.h]/, ":") ?? null,
    aceptado: vR ? (/rechaz|no acept|renunc|\bno\b/.test(vR) ? false : /acept|\bsi\b/.test(vR) ? true : null) : null,
  };
}

function parse(texto: string) {
  const t = norm(texto);
  if (/(?:^|\n)\s*puntos?\b/.test(t)) { const pl = parsePlantilla(t); if (pl) return pl; }
  // Puntos: número con decimales (98,512 / 98.5) o seguido de "puntos/pts"
  const mP = t.match(/(\d{1,3}[.,]\d{1,3})\s*(?:puntos|pts|ptos|p\b)?/) ?? t.match(/(\d{1,3})\s*(?:puntos|pts|ptos)\b/);
  const puntos = mP ? parseFloat(mP[1].replace(",", ".")) : null;
  if (puntos == null || puntos <= 0 || puntos > 400) return null;

  const areas = new Set<number>();
  for (const m of t.matchAll(/\barea\s*(\d{1,2}|ix|viii|vii|vi|iv|v|iii|ii|i)\b/g)) {
    const n = /^\d/.test(m[1]) ? +m[1] : ROM[m[1]]; if (n >= 1 && n <= 9) areas.add(n);
  }
  if (!areas.size) for (const [re, n] of LUGARES) if (re.test(t)) areas.add(n);

  let ambito: string | null = null;
  if (/\bsuap\b|urgencias? (de )?primaria|\bsue\b|061/.test(t)) ambito = "SUAP";
  else if (/salud mental|\bcsm\b/.test(t)) ambito = "SM";
  else if (/\bap\b|primaria|centro de salud|consultorio|\bcs\b/.test(t)) ambito = "AP";
  else if (/\bae\b|hospital|especializada|planta|quirofano|uci\b|urgencias/.test(t)) ambito = "AE";
  else if (/resto administracion|\bcarm\b|imas|residencia/.test(t)) ambito = "RA";

  let tipo: string | null = null;
  const mT = t.match(/\b(stm|stc|evm|evc|rfc|rfm|ctp|vac|cld|onm)\b/);
  if (mT) tipo = mT[1].toUpperCase();
  else if (/vacante|interin/.test(t)) tipo = "VAC";
  else if (/larga duracion/.test(t)) tipo = "CLD";
  else if (/tiempo parcial|parcial/.test(t)) tipo = "CTP";
  else if (/eventual/.test(t)) tipo = /corta/.test(t) ? "EVC" : "EVM";
  else if (/sustituc|sustit|suplencia/.test(t)) tipo = /corta|dia\b|dias\b/.test(t) ? "STC" : "STM";

  let categoria: string | null = null;
  if (/matrona/.test(t)) categoria = "Matronas";
  else if (/familiar y comunitaria|efyc|eir familiar/.test(t)) categoria = "Enfermeros especialistas en enfermería familiar y comunitaria";
  else if (/enfermer[ao]s? (especialista )?(de |en )?pediatri|eir pediatri/.test(t)) categoria = "Enfermeros especialistas en pediatría";
  else if (/enfermer[ao]s? (especialista )?(de |en )?salud mental/.test(t)) categoria = "Enfermeros especialistas en salud mental";
  else if (/enfermeria del trabajo/.test(t)) categoria = "Enfermería del trabajo";
  else if (/\btcae\b|auxiliar de enfermeria|celador|administrativ|tes\b|fisio/.test(t)) categoria = "otra";

  if (!areas.size && !ambito) return null;
  return { puntos, areas: areas.size ? [...areas] : null, ambito, tipo, categoria };
}

Deno.serve(async (req) => {
  const u = new URL(req.url);

  // Configuración del webhook (solo con el token interno de la app)
  if (u.searchParams.get("setup")) {
    const { data: ok } = await sb.rpc("bolsa_sms_token_ok", { p_token: req.headers.get("x-cron-token") ?? "" });
    if (!ok) return new Response("no autorizado", { status: 401 });
    if (!TOKEN) return Response.json({ ok: false, error: "Falta el secreto TELEGRAM_BOT_TOKEN" });
    const { data: secret } = await sb.rpc("bolsa_sms_telegram_secret");
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/setWebhook`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: SELF, secret_token: secret, allowed_updates: ["message", "edited_message", "channel_post"], drop_pending_updates: false }),
    });
    const me = await (await fetch(`https://api.telegram.org/bot${TOKEN}/getMe`)).json();
    const info = await (await fetch(`https://api.telegram.org/bot${TOKEN}/getWebhookInfo`)).json();
    return Response.json({ setWebhook: await r.json(), bot: me?.result?.username, webhook: { url: info?.result?.url, pendientes: info?.result?.pending_update_count, error: info?.result?.last_error_message } });
  }
  if (u.searchParams.get("test")) return Response.json(parse(u.searchParams.get("test")!));

  // Mensajes de Telegram
  const { data: ok } = await sb.rpc("bolsa_sms_telegram_secret_ok", { p: req.headers.get("x-telegram-bot-api-secret-token") ?? "" });
  if (!ok) return new Response("no autorizado", { status: 401 });
  const upd = await req.json().catch(() => null);
  const msg = upd?.message ?? upd?.edited_message ?? upd?.channel_post;
  const texto: string = msg?.text ?? msg?.caption ?? "";
  if (!msg || !texto || msg.chat?.type === "private") return new Response("ok");
  const p = parse(texto);
  // Los no reconocidos con números se guardan solo como texto (sin autor, 14 días, no públicos) para afinar el lector
  if (p || (/\d/.test(texto) && texto.length < 600)) {
    await sb.rpc("bolsa_sms_guardar_aviso", { p: {
      chat_id: msg.chat.id, message_id: msg.message_id, enviado_at: new Date(msg.date * 1000).toISOString(),
      ...(p ?? {}), texto: texto.replace(/@\w+/g, "@…"),
    } });
  }
  return new Response("ok");
});
