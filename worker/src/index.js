// Worker de recordatorios de notapp (Cloudflare Workers).
//
// Hace de "reloj" (cron cada minuto) y manda los avisos por el bot de Telegram.
// Falla cerrado: si falta cualquier ajuste obligatorio, rechaza todo.
//
// Ajustes (wrangler.toml / panel de Cloudflare):
//   Secretos:  TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, LINK_SECRET
//   Variables: ALLOWED_CHAT_IDS  (chat_id permitidos, separados por coma)
//              ALLOWED_ORIGINS   (orígenes exactos, separados por coma)
//   Enlaces:   KV  RECORDATORIOS; límites LIMITE y LIMITE_AVISOS
//
// Autenticación: cada chat permitido le escribe /vincular al bot y recibe un
// código "v1.<chatId>.<firma>" (HMAC-SHA256 con LINK_SECRET). La app lo pega
// una vez y lo manda en "Authorization: Bearer <código>". El chat_id sale del
// código firmado, nunca del cuerpo del pedido, así que nadie puede mandar
// mensajes a otro chat ni borrar recordatorios ajenos.

const MAX_BODY = 8 * 1024;
const MAX_TITLE = 200;
const MAX_TEXT = 1000;
const MAX_REMINDERS = 500;
const MAX_PENDING = 50;
const STALE_MS = 6 * 60 * 60 * 1000; // no mandar avisos con más de 6 h de atraso
const NOTE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CODE_RE = /^v1\.(-?\d{1,20})\.([A-Za-z0-9_-]{43})$/;
const RECURRENCES = new Set(["once", "daily", "weekly", "monthly"]);
const DAY = 24 * 60 * 60 * 1000;

const enc = new TextEncoder();

// ── utilidades ──────────────────────────────────────────────────────────
function list(value) {
  return String(value || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function configOk(env) {
  return Boolean(
    env.TELEGRAM_BOT_TOKEN &&
      env.TELEGRAM_WEBHOOK_SECRET &&
      env.LINK_SECRET &&
      String(env.LINK_SECRET).length >= 32 &&
      list(env.ALLOWED_CHAT_IDS).length &&
      list(env.ALLOWED_ORIGINS).length &&
      env.RECORDATORIOS &&
      env.LIMITE &&
      typeof env.LIMITE.limit === "function"
  );
}

function b64url(buf) {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(str) {
  const s = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacKey(secret) {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

export async function makeLinkCode(chatId, secret) {
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`v1:${chatId}`));
  return `v1.${chatId}.${b64url(sig)}`;
}

// Devuelve el chat_id si el código es válido y el chat sigue permitido; si no, null.
async function chatFromCode(code, env) {
  const m = CODE_RE.exec(code || "");
  if (!m) return null;
  const [, chatId, sig] = m;
  if (!list(env.ALLOWED_CHAT_IDS).includes(chatId)) return null;
  const key = await hmacKey(env.LINK_SECRET);
  // crypto.subtle.verify compara en tiempo constante.
  const ok = await crypto.subtle.verify("HMAC", key, fromB64url(sig), enc.encode(`v1:${chatId}`));
  return ok ? chatId : null;
}

function sameSecret(a, b) {
  const x = enc.encode(String(a || ""));
  const y = enc.encode(String(b || ""));
  if (!x.length || x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function json(data, status, origin) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    Vary: "Origin",
  };
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  return new Response(JSON.stringify(data), { status, headers });
}

async function readJson(request) {
  const len = Number(request.headers.get("Content-Length") || 0);
  if (len > MAX_BODY) return null;
  const text = await request.text();
  if (text.length > MAX_BODY) return null;
  try {
    const data = JSON.parse(text);
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function clip(value, max) {
  return String(value == null ? "" : value).slice(0, max);
}

function recurrenceType(r) {
  const t = typeof r === "string" ? r : r && typeof r === "object" ? r.type : "once";
  return RECURRENCES.has(t) ? t : null;
}

async function loadChat(env, chatId) {
  const doc = await env.RECORDATORIOS.get(`chat:${chatId}`, "json");
  return {
    reminders: (doc && doc.reminders) || {},
    pending: (doc && doc.pending) || [],
  };
}

async function saveChat(env, chatId, doc) {
  await env.RECORDATORIOS.put(`chat:${chatId}`, JSON.stringify(doc));
}

async function sendTelegram(env, chatId, text) {
  // Solo texto plano (sin parse_mode) para que nadie meta formato o enlaces raros.
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: clip(text, 4000), disable_web_page_preview: true }),
  });
  return res.ok;
}

// Última vez que tocaba sonar (<= now) según la repetición; null si todavía no.
export function lastOccurrence(fireAt, type, now) {
  if (fireAt > now) return null;
  if (type === "once") return fireAt;
  if (type === "daily" || type === "weekly") {
    const p = type === "daily" ? DAY : 7 * DAY;
    return fireAt + Math.floor((now - fireAt) / p) * p;
  }
  // mensual
  const base = new Date(fireAt);
  let k = 0;
  let last = fireAt;
  for (;;) {
    const d = new Date(base);
    d.setUTCMonth(base.getUTCMonth() + k + 1);
    if (d.getTime() > now || k > 1200) return last;
    last = d.getTime();
    k++;
  }
}

// ── rutas de la app ─────────────────────────────────────────────────────
async function handleApi(request, env, url, origin) {
  const ip = request.headers.get("CF-Connecting-IP") || "sin-ip";
  if (!(await env.LIMITE.limit({ key: `ip:${ip}` })).success) {
    return json({ error: "demasiados pedidos" }, 429, origin);
  }

  const auth = request.headers.get("Authorization") || "";
  const code = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const chatId = await chatFromCode(code, env);
  if (!chatId) return json({ error: "no autorizado" }, 401, origin);

  if (!(await env.LIMITE.limit({ key: `chat:${chatId}` })).success) {
    return json({ error: "demasiados pedidos" }, 429, origin);
  }

  const path = url.pathname;
  const method = request.method;

  if (path === "/reminder" && method === "POST") {
    const body = await readJson(request);
    if (!body) return json({ error: "pedido inválido" }, 400, origin);
    if (body.chatId != null && String(body.chatId) !== chatId) {
      return json({ error: "chat no permitido" }, 403, origin);
    }
    const noteId = String(body.noteId || "");
    const fireAt = Number(body.fireAt);
    const type = recurrenceType(body.recurrence);
    if (!NOTE_ID_RE.test(noteId) || !Number.isFinite(fireAt) || fireAt <= 0 || !type) {
      return json({ error: "pedido inválido" }, 400, origin);
    }
    const now = Date.now();
    const doc = await loadChat(env, chatId);
    const prev = doc.reminders[noteId];
    if (type === "once" && fireAt < now - STALE_MS && !prev) {
      return json({ ok: true, ignored: "pasado" }, 200, origin); // no guardar avisos viejos
    }
    if (!prev && Object.keys(doc.reminders).length >= MAX_REMINDERS) {
      return json({ error: "límite de recordatorios" }, 409, origin);
    }
    const next = {
      title: clip(body.title || "Nota sin título", MAX_TITLE),
      text: clip(body.text, MAX_TEXT),
      fireAt,
      type,
      // Si no cambió la hora ni la repetición, se conserva lo ya enviado (evita duplicados).
      lastSent: prev && prev.fireAt === fireAt && prev.type === type ? prev.lastSent || 0 : 0,
    };
    if (prev && JSON.stringify(prev) === JSON.stringify(next)) return json({ ok: true }, 200, origin);
    doc.reminders[noteId] = next;
    await saveChat(env, chatId, doc);
    return json({ ok: true }, 200, origin);
  }

  if (path === "/reminder" && method === "DELETE") {
    const noteId = url.searchParams.get("noteId") || "";
    if (!NOTE_ID_RE.test(noteId)) return json({ error: "pedido inválido" }, 400, origin);
    const doc = await loadChat(env, chatId);
    if (doc.reminders[noteId]) {
      delete doc.reminders[noteId];
      await saveChat(env, chatId, doc);
    }
    return json({ ok: true }, 200, origin);
  }

  if (path === "/pending-notes" && method === "GET") {
    const doc = await loadChat(env, chatId);
    return json({ items: doc.pending }, 200, origin);
  }

  if (path === "/pending-notes" && method === "DELETE") {
    const id = url.searchParams.get("id") || "";
    if (!NOTE_ID_RE.test(id)) return json({ error: "pedido inválido" }, 400, origin);
    const doc = await loadChat(env, chatId);
    const before = doc.pending.length;
    doc.pending = doc.pending.filter((p) => p.id !== id);
    if (doc.pending.length !== before) await saveChat(env, chatId, doc);
    return json({ ok: true }, 200, origin);
  }

  if (path === "/alert" && method === "POST") {
    if (!env.LIMITE_AVISOS || typeof env.LIMITE_AVISOS.limit !== "function") {
      return json({ error: "servicio no configurado" }, 503, origin);
    }
    if (!(await env.LIMITE_AVISOS.limit({ key: `chat:${chatId}` })).success) {
      return json({ error: "demasiados avisos" }, 429, origin);
    }
    const body = await readJson(request);
    if (!body) return json({ error: "pedido inválido" }, 400, origin);
    if (body.chatId != null && String(body.chatId) !== chatId) {
      return json({ error: "chat no permitido" }, 403, origin);
    }
    const title = clip(body.title || "Aviso", MAX_TITLE);
    const text = clip(body.text, MAX_TEXT);
    const source = /^[a-z0-9-]{1,32}$/.test(body.source || "") ? body.source : "otra-app";
    await sendTelegram(env, chatId, `⚠️ ${title}\n${text}`);
    const doc = await loadChat(env, chatId);
    const id = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    doc.pending = [...doc.pending, { id, title, text, source, createdAt: Date.now() }].slice(-MAX_PENDING);
    await saveChat(env, chatId, doc);
    return json({ ok: true }, 200, origin);
  }

  return json({ error: "no encontrado" }, 404, origin);
}

// ── webhook del bot (/vincular) ─────────────────────────────────────────
async function handleWebhook(request, env) {
  const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!sameSecret(secret, env.TELEGRAM_WEBHOOK_SECRET)) return new Response("no autorizado", { status: 401 });
  const update = await readJson(request);
  const msg = update && update.message;
  const chatId = msg && msg.chat && msg.chat.id != null ? String(msg.chat.id) : null;
  const text = msg && typeof msg.text === "string" ? msg.text.trim() : "";
  if (!chatId || !/^\/(start|vincular)(@\w+)?$/.test(text)) return new Response("ok");
  if (list(env.ALLOWED_CHAT_IDS).includes(chatId)) {
    const code = await makeLinkCode(chatId, env.LINK_SECRET);
    await sendTelegram(
      env,
      chatId,
      `Tu código para notapp (no lo compartas):\n\n${code}\n\nPégalo en notapp → Recordatorio → Conectar Telegram.`
    );
  } else {
    await sendTelegram(env, chatId, `Este bot es privado. Tu chat_id es ${chatId}; pídele al dueño que lo agregue.`);
  }
  return new Response("ok");
}

// ── reloj (cron) ────────────────────────────────────────────────────────
export async function runCron(env, now = Date.now()) {
  if (!configOk(env)) return;
  for (const chatId of list(env.ALLOWED_CHAT_IDS)) {
    const doc = await loadChat(env, chatId);
    let changed = false;
    for (const [noteId, r] of Object.entries(doc.reminders)) {
      const due = lastOccurrence(r.fireAt, r.type, now);
      if (due != null && due > (r.lastSent || 0)) {
        if (now - due <= STALE_MS) {
          const ok = await sendTelegram(env, chatId, `🔔 ${r.title}${r.text ? `\n${r.text}` : ""}`);
          if (!ok) continue; // se reintenta el próximo minuto
        }
        r.lastSent = due;
        changed = true;
      }
      if (r.type === "once" && r.lastSent && now - r.fireAt > 30 * DAY) {
        delete doc.reminders[noteId];
        changed = true;
      }
    }
    if (changed) await saveChat(env, chatId, doc);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!configOk(env)) return json({ error: "servicio no configurado" }, 503);

    if (url.pathname === "/telegram" && request.method === "POST") return handleWebhook(request, env);

    // Origen estricto: solo las páginas de la app.
    const origin = request.headers.get("Origin") || "";
    if (!list(env.ALLOWED_ORIGINS).includes(origin)) return json({ error: "origen no permitido" }, 403);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "GET, POST, DELETE",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Access-Control-Max-Age": "600",
          Vary: "Origin",
        },
      });
    }
    return handleApi(request, env, url, origin);
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runCron(env));
  },
};
