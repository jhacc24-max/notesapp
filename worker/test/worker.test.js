// Pruebas del Worker con el corredor de Node (node --test), sin dependencias.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker, { makeLinkCode, runCron, lastOccurrence } from "../src/index.js";

const ORIGIN = "https://jhacc24-max.github.io";
const SECRET = "s".repeat(40);
const OWNER = "111111";
const OTHER = "222222"; // chat que no está permitido

function kv() {
  const m = new Map();
  return {
    m,
    async get(k, type) {
      const v = m.get(k);
      return v == null ? null : type === "json" ? JSON.parse(v) : v;
    },
    async put(k, v) {
      m.set(k, v);
    },
  };
}

function limiter(max = 1000) {
  const counts = new Map();
  return {
    async limit({ key }) {
      const n = (counts.get(key) || 0) + 1;
      counts.set(key, n);
      return { success: n <= max };
    },
  };
}

let env;
let sent;

beforeEach(() => {
  sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response("{}", { status: 200 });
  };
  env = {
    TELEGRAM_BOT_TOKEN: "bot-token-de-prueba",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secreto",
    LINK_SECRET: SECRET,
    ALLOWED_CHAT_IDS: OWNER,
    ALLOWED_ORIGINS: ORIGIN,
    RECORDATORIOS: kv(),
    LIMITE: limiter(),
    LIMITE_AVISOS: limiter(5),
  };
});

function req(path, { method = "GET", body, token, origin = ORIGIN, headers = {} } = {}) {
  const h = { ...headers };
  if (origin) h.Origin = origin;
  if (token) h.Authorization = `Bearer ${token}`;
  if (body) h["Content-Type"] = "application/json";
  return new Request(`https://notapp-reminders.example.workers.dev${path}`, {
    method,
    headers: h,
    body: body ? JSON.stringify(body) : undefined,
  });
}

const reminder = (extra = {}) => ({
  noteId: "n1",
  title: "Pastilla",
  text: "Tomar con agua",
  fireAt: Date.now() + 60_000,
  recurrence: "once",
  ...extra,
});

// ── ataques que deben fallar ────────────────────────────────────────────
test("sin código: crear recordatorio da 401", async () => {
  const res = await worker.fetch(req("/reminder", { method: "POST", body: reminder({ chatId: OWNER }) }), env);
  assert.equal(res.status, 401);
  assert.equal(env.RECORDATORIOS.m.size, 0);
});

test("sin código: borrar recordatorio da 401 y no borra", async () => {
  const token = await makeLinkCode(OWNER, SECRET);
  await worker.fetch(req("/reminder", { method: "POST", body: reminder(), token }), env);
  const res = await worker.fetch(req("/reminder?noteId=n1", { method: "DELETE" }), env);
  assert.equal(res.status, 401);
  const doc = JSON.parse(env.RECORDATORIOS.m.get(`chat:${OWNER}`));
  assert.ok(doc.reminders.n1);
});

test("sin código: /alert no manda nada por Telegram", async () => {
  const res = await worker.fetch(req("/alert", { method: "POST", body: { chatId: OTHER, title: "spam", text: "x" } }), env);
  assert.equal(res.status, 401);
  assert.equal(sent.length, 0);
});

test("código falsificado o firmado con otra clave da 401", async () => {
  const fake = await makeLinkCode(OWNER, "otra-clave-".repeat(4));
  const res = await worker.fetch(req("/pending-notes", { token: fake }), env);
  assert.equal(res.status, 401);
  const res2 = await worker.fetch(req("/pending-notes", { token: "v1.111111.abc" }), env);
  assert.equal(res2.status, 401);
});

test("código válido de un chat que no está en la lista da 401", async () => {
  const token = await makeLinkCode(OTHER, SECRET);
  const res = await worker.fetch(req("/alert", { method: "POST", body: { title: "x" }, token }), env);
  assert.equal(res.status, 401);
  assert.equal(sent.length, 0);
});

test("con código propio no se puede apuntar a otro chat_id", async () => {
  const token = await makeLinkCode(OWNER, SECRET);
  const res = await worker.fetch(req("/alert", { method: "POST", body: { chatId: OTHER, title: "x" }, token }), env);
  assert.equal(res.status, 403);
  assert.equal(sent.length, 0);
});

test("origen ajeno o sin origen da 403", async () => {
  const token = await makeLinkCode(OWNER, SECRET);
  const res = await worker.fetch(req("/pending-notes", { token, origin: "https://atacante.example" }), env);
  assert.equal(res.status, 403);
  const res2 = await worker.fetch(req("/pending-notes", { token, origin: null }), env);
  assert.equal(res2.status, 403);
  const pre = await worker.fetch(req("/reminder", { method: "OPTIONS", origin: "https://atacante.example" }), env);
  assert.equal(pre.status, 403);
});

test("falta configuración: todo da 503 (falla cerrado)", async () => {
  const token = await makeLinkCode(OWNER, SECRET);
  for (const k of ["TELEGRAM_BOT_TOKEN", "LINK_SECRET", "ALLOWED_CHAT_IDS", "ALLOWED_ORIGINS", "LIMITE", "RECORDATORIOS", "TELEGRAM_WEBHOOK_SECRET"]) {
    const e = { ...env, [k]: k === "ALLOWED_CHAT_IDS" || k === "ALLOWED_ORIGINS" ? "" : undefined };
    const res = await worker.fetch(req("/pending-notes", { token }), e);
    assert.equal(res.status, 503, k);
  }
  const short = { ...env, LINK_SECRET: "corta" };
  assert.equal((await worker.fetch(req("/pending-notes", { token }), short)).status, 503);
});

test("límite de pedidos: el pedido 61 en un minuto da 429", async () => {
  env.LIMITE = limiter(60);
  const token = await makeLinkCode(OWNER, SECRET);
  let last;
  for (let i = 0; i < 61; i++) last = await worker.fetch(req("/pending-notes", { token }), env);
  assert.equal(last.status, 429);
});

test("límite de avisos: el sexto /alert en un minuto da 429", async () => {
  const token = await makeLinkCode(OWNER, SECRET);
  let last;
  for (let i = 0; i < 6; i++) last = await worker.fetch(req("/alert", { method: "POST", body: { title: "a" }, token }), env);
  assert.equal(last.status, 429);
  assert.equal(sent.length, 5);
});

test("webhook sin la clave secreta de Telegram da 401", async () => {
  const r = new Request("https://w.example/telegram", {
    method: "POST",
    body: JSON.stringify({ message: { chat: { id: Number(OWNER) }, text: "/vincular" } }),
  });
  const res = await worker.fetch(r, env);
  assert.equal(res.status, 401);
  assert.equal(sent.length, 0);
});

test("pedido demasiado grande da 400", async () => {
  const token = await makeLinkCode(OWNER, SECRET);
  const res = await worker.fetch(req("/reminder", { method: "POST", body: reminder({ text: "x".repeat(10_000) }), token }), env);
  assert.equal(res.status, 400);
});

// ── uso normal ──────────────────────────────────────────────────────────
test("vincular: el bot responde con un código que funciona", async () => {
  const r = new Request("https://w.example/telegram", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": "webhook-secreto" },
    body: JSON.stringify({ message: { chat: { id: Number(OWNER) }, text: "/vincular" } }),
  });
  assert.equal((await worker.fetch(r, env)).status, 200);
  assert.equal(sent.length, 1);
  assert.equal(String(sent[0].body.chat_id), OWNER);
  const code = sent[0].body.text.match(/v1\.\S+/)[0];
  const res = await worker.fetch(req("/pending-notes", { token: code }), env);
  assert.equal(res.status, 200);
});

test("vincular desde un chat no permitido: no da código", async () => {
  const r = new Request("https://w.example/telegram", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": "webhook-secreto" },
    body: JSON.stringify({ message: { chat: { id: Number(OTHER) }, text: "/start" } }),
  });
  await worker.fetch(r, env);
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0].body.text, /v1\./);
});

test("preflight CORS del origen de la app da 204", async () => {
  const res = await worker.fetch(req("/reminder", { method: "OPTIONS" }), env);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.match(res.headers.get("Access-Control-Allow-Headers"), /Authorization/);
});

test("crear, sonar una sola vez y borrar un recordatorio", async () => {
  const token = await makeLinkCode(OWNER, SECRET);
  const fireAt = Date.now() + 60_000;
  const res = await worker.fetch(req("/reminder", { method: "POST", body: reminder({ fireAt, recurrence: { type: "once" } }), token }), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);

  await runCron(env, fireAt - 1000);
  assert.equal(sent.length, 0); // todavía no
  await runCron(env, fireAt + 1000);
  assert.equal(sent.length, 1);
  assert.equal(String(sent[0].body.chat_id), OWNER);
  assert.match(sent[0].body.text, /Pastilla/);
  // la app vuelve a mandar el mismo recordatorio al abrirse: no se repite
  await worker.fetch(req("/reminder", { method: "POST", body: reminder({ fireAt }), token }), env);
  await runCron(env, fireAt + 61_000);
  assert.equal(sent.length, 1);

  const del = await worker.fetch(req("/reminder?noteId=n1", { method: "DELETE", token }), env);
  assert.equal(del.status, 200);
  const doc = JSON.parse(env.RECORDATORIOS.m.get(`chat:${OWNER}`));
  assert.equal(doc.reminders.n1, undefined);
});

test("recordatorio diario suena cada día", async () => {
  const token = await makeLinkCode(OWNER, SECRET);
  const fireAt = Date.now() + 60_000;
  await worker.fetch(req("/reminder", { method: "POST", body: reminder({ fireAt, recurrence: { type: "daily", times: ["08:00"] } }), token }), env);
  await runCron(env, fireAt + 1000);
  await runCron(env, fireAt + 2000);
  await runCron(env, fireAt + 86_400_000 + 1000);
  assert.equal(sent.length, 2);
});

test("gastomed: /alert avisa por Telegram y deja nota pendiente que la app lee y borra", async () => {
  const token = await makeLinkCode(OWNER, SECRET);
  const res = await worker.fetch(req("/alert", { method: "POST", body: { chatId: OWNER, title: "Stock bajo", text: "Comprar", source: "gastomed" }, token }), env);
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.parse_mode, undefined); // texto plano
  const list = await (await worker.fetch(req("/pending-notes", { token }), env)).json();
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].source, "gastomed");
  const del = await worker.fetch(req(`/pending-notes?id=${list.items[0].id}`, { method: "DELETE", token }), env);
  assert.equal(del.status, 200);
  const after = await (await worker.fetch(req("/pending-notes", { token }), env)).json();
  assert.equal(after.items.length, 0);
});

test("lastOccurrence mensual", () => {
  const base = Date.UTC(2026, 0, 15, 13, 0);
  assert.equal(lastOccurrence(base, "monthly", base - 1), null);
  assert.equal(lastOccurrence(base, "monthly", Date.UTC(2026, 2, 20)), Date.UTC(2026, 2, 15, 13, 0));
});
