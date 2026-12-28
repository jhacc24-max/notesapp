// Prueba el código de index.html que habla con el Worker (sin navegador).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

function cargarCliente() {
  const html = fs.readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  const code = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((b) => b.includes("__telegramConnect"));
  const store = new Map();
  const calls = [];
  const ctx = {
    console, Date, JSON, String, encodeURIComponent,
    URL: { createObjectURL: () => "blob:x" },
    Blob: class {},
    document: { getElementById: () => ({ setAttribute() {} }), addEventListener() {} },
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    navigator: { serviceWorker: { register: () => Promise.resolve({}), ready: Promise.resolve({}) } },
    fetch: async (url, init) => { calls.push({ url, init }); return { ok: true, text: async () => "" }; },
    addEventListener() {},
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return { w: ctx, store, calls };
}

test("la app manda el código de vinculación en cada pedido y no llama sin él", async () => {
  const { w, store, calls } = cargarCliente();
  assert.equal(w.__telegramConnect("123456"), false); // un chat_id suelto ya no basta
  const note = { id: "n1", title: "t", reminder: new Date(Date.now() + 60_000).toISOString() };
  await w.__syncReminderToCloud(note);
  assert.equal(calls.length, 0);

  const code = "v1.123456." + "A".repeat(43);
  assert.equal(w.__telegramConnect(code), true);
  assert.equal(store.get("telegram_chat_id"), "123456");
  await w.__syncReminderToCloud(note);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${code}`);
  await w.__syncReminderToCloud({ ...note, reminder: null });
  assert.equal(calls[1].init.method, "DELETE");
  assert.equal(calls[1].init.headers.Authorization, `Bearer ${code}`);

  w.__telegramDisconnect();
  assert.equal(store.has("telegram_token"), false);
});
