// ПОЛЛЕР ЗАКАЗОВ ЯНДЕКС ЕДЫ (без официального API, через внутренний API кабинета vendor.yandex.ru)
//
// Идея: повторяет именно то, что делает браузер кабинета после входа — дёргает внутренний
// endpoint активных заказов. Официальный токен Яндекса не нужен: используется OAuth-токен
// Яндекс ID (заголовок x-oauth), который вставляется в env.
//
// Как работает:
//  1. Каждые POLL_INTERVAL_MS (по умолч. 30с) делает GET /v2/active.
//  2. Сравнивает id заказов с уже виденными (файл .seen-orders).
//  3. Новый заказ со статусом "new":
//       - в CHAT_ALERT_ID  -> "‼️Яндекс ‼️"
//       - в CHAT_ORDERS_ID -> полный заказ (названия позиций и количества)
//  4. Если токен протух (401/403/редирект на вход) -> пишет САМ в CHAT_ADMIN_ID,
//     что нужно вставить свежий токен в env (и только один раз, без спама).
//
// ENV:
//  BOT_TOKEN          — токен Telegram-бота (тот же, что у bot.cjs)
//  CHAT_ALERT_ID      — чат, куда шлём "‼️Яндекс ‼️"
//  CHAT_ORDERS_ID     — чат, куда шлём полный заказ
//  CHAT_ORDERS_THREAD_ID — (опц.) в форумных группах — id темы, куда слать полный заказ
//  CHAT_ALERT_THREAD_ID   — (опц.) в форумных группах — id темы, куда слать "‼️Яндекс ‼️"
//  CHAT_ADMIN_ID      — лог-чат: бот пишет сюда ТЕХНИЧЕСКИЕ сообщения (токен протух,
//                       ошибки сети/Telegram). СЛУЖЕБНАЯ почта, отдельно от чатов с людьми.
//                       (если нет — берём CHAT_ORDERS_ID)
//  VENDOR_OAUTH       — Bearer-токен из кабинета (y0__...)
//  VENDOR_PARTNER_ID  — x-partner-id из кабинета
//  VENDOR_API_URL     — по умолчанию https://vendor.yandex.ru
//  POLL_INTERVAL_MS   — период опроса (по умолчанию 30000)

const TOKEN = process.env.BOT_TOKEN || "";
const CHAT_ALERT = Number(process.env.CHAT_ALERT_ID || 0);
const CHAT_ORDERS = Number(process.env.CHAT_ORDERS_ID || CHAT_ALERT);
const CHAT_ADMIN = Number(process.env.CHAT_ADMIN_ID || CHAT_ORDERS); // лог-чат для тех. сообщений
const CHAT_ALERT_THREAD = Number(process.env.CHAT_ALERT_THREAD_ID || 0) || undefined;
const CHAT_ORDERS_THREAD = Number(process.env.CHAT_ORDERS_THREAD_ID || 0) || undefined;
const VENDOR_OAUTH = process.env.VENDOR_OAUTH || "";
const VENDOR_PARTNER_ID = process.env.VENDOR_PARTNER_ID || "";
const VENDOR_API_URL = (process.env.VENDOR_API_URL || "https://vendor.yandex.ru").replace(/\/+$/, "");
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 30000);

// Анти-спам: технические сообщения об ошибках шлём в лог-чат не чаще раза в 10 минут.
const ERR_LOG_INTERVAL_MS = 10 * 60 * 1000;
let lastErrLog = 0;
async function logError(msg) {
  const now = Date.now();
  if (now - lastErrLog < ERR_LOG_INTERVAL_MS) return; // уже писали недавно — не спамим
  lastErrLog = now;
  await tgSend(CHAT_ADMIN, "⚠️ Служебное (лог):\n" + msg);
}

const TG_API = "https://api.telegram.org/bot" + TOKEN;
const ACTIVE_URL = VENDOR_API_URL + "/4.0/restapp-front/eats-restapp-orders/v2/active";
const SEEN_FILE = __dirname + "/.seen-orders";
// Диагностика: поллер пишет сюда итог каждого тика, health-сервер отдаёт его на /diag.
const DIAG_FILE = __dirname + "/.poller-diag.json";

const fs = require("fs");

function loadSeen() {
  try {
    const arr = JSON.parse(fs.readFileSync(SEEN_FILE, "utf8"));
    return new Set(Array.isArray(arr) ? arr : []);
  } catch (e) { return new Set(); }
}
function saveSeen() {
  // просто пишем текущий Set (он уже ограничен). cap для надёжности.
  const arr = Array.from(seen).slice(-2000);
  try { fs.writeFileSync(SEEN_FILE, JSON.stringify(arr)); } catch (e) { /* не критично */ }
}

// ---------- Telegram ----------
async function tgSend(chatId, text, threadId) {
  if (!chatId || !text) return;
  const payload = { chat_id: chatId, text: text.slice(0, 4000) };
  if (threadId) payload.message_thread_id = threadId;
  try {
    const r = await fetch(TG_API + "/sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const j = await r.json();
    if (!j.ok) throw new Error("TG " + (j.description || "error"));
  } catch (e) {
    console.error("TG send err:", e.message);
  }
}

// ---------- Парсинг заказа ----------
// Реальную структуру полей мы ещё НЕ сняли (заказов пока не было). Пишем дефензивно:
// перебираем типичные имена полей, чтобы корректно отдать состав и клиента на живом заказе,
// и выводим "сырой" блок, если поля устроены иначе (для первой доводки).
function pick(obj, keys) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
}

function formatOrder(order) {
  if (!order || typeof order !== "object") return "(пустой заказ)";
  const id = pick(order, ["id", "orderId", "eatsId", "EatsId", "partnerOrderId"]);
  const lines = [];
  lines.push("📦 Новый заказ" + (id ? " " + id : ""));
  lines.push("────────────────");

  // клиент
  const client = pick(order, ["client", "customer", "clientInfo"]) || {};
  const clientName = pick(order, ["clientName", "customerName"])
    || pick(client, ["name", "clientName", "firstName"]);
  if (clientName) lines.push("👤 Клиент: " + clientName);

  // телефон
  const phone = pick(order, ["phone", "phoneNumber", "PhoneNumber"])
    || pick(client, ["phone", "phoneNumber"]);
  if (phone) lines.push("📞 Телефон: " + phone);

  // адрес
  const addrObj = pick(order, ["deliveryAddress", "address", "delivery"] );
  let addr = null;
  if (typeof addrObj === "string") addr = addrObj;
  else if (addrObj && typeof addrObj === "object") {
    addr = addrObj.full || addrObj.text || addrObj.address
      || [addrObj.city, addrObj.street, addrObj.house, addrObj.flat].filter(Boolean).join(", ");
  }
  if (addr) lines.push("📍 Адрес: " + addr);

  // позиции: ищем массив items
  const items = pick(order, ["items", "positions", "products", "itemsList", "orderItems", "orderItemsList"]);
  lines.push("── Позиции ──");
  if (Array.isArray(items) && items.length) {
    for (const it of items) {
      const n = pick(it, ["name", "title", "productName", "ProductName", "itemName"])
        || pick(it, ["product", "item"]) || "?";
      let q = pick(it, ["quantity", "count", "amount", "OrderItemQuantity"]);
      const price = pick(it, ["price"]);
      let line = "• " + n;
      if (q !== undefined) line += " x " + q;
      if (price !== undefined) line += " (" + price + " руб)";
      lines.push(line);
    }
  } else {
    lines.push("(позиции не найдены — поля структуры уточнить на живом заказе)");
    // чтобы не терять данные — подстраховка сырым видом
    const raw = JSON.stringify(order);
    if (raw && raw.length < 1800) lines.push("RAW: " + raw);
  }

  return lines.join("\n");
}

// собираем все заказы из orders_by_status
function collectOrders(payload) {
  const list = [];
  if (payload && Array.isArray(payload.orders_by_status)) {
    for (const group of payload.orders_by_status) {
      if (Array.isArray(group.orders)) {
        for (const o of group.orders) {
          const id = pick(o, ["id", "orderId", "eatsId"]);
          if (id) list.push({ id: String(id), order: o, status: group.status });
        }
      }
    }
  } else if (Array.isArray(payload)) {
    for (const o of payload) {
      const id = pick(o, ["id", "orderId", "eatsId"]);
      if (id) list.push({ id: String(id), order: o, status: o.status });
    }
  }
  return list;
}

// ---------- HTTP к кабинету ----------
async function fetchActive() {
  const res = await fetch(ACTIVE_URL, {
    method: "GET",
    headers: {
      "accept": "application/json, text/plain, */*",
      "x-oauth": "Bearer " + VENDOR_OAUTH,
      "x-partner-id": VENDOR_PARTNER_ID,
      "x-platform": "restapp_web_desktop",
      "x-app-version": process.env.VENDOR_APP_VERSION || "1.169.0",
      "x-language": "ru",
      "x-device-id": "web_device_id",
      "referer": VENDOR_API_URL + "/active",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150 Safari/537.36"
    },
    signal: AbortSignal.timeout(15000)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  // признак протухшего токена: 401/403, либо не-JSON (страница входа/капчи)
  const authFail = res.status === 401 || res.status === 403 || (res.status >= 400 && !json) || json === null;
  return { ok: res.ok, status: res.status, json, authFail };
}

function saveDiag(obj) {
  try { fs.writeFileSync(DIAG_FILE, JSON.stringify(obj)); } catch (e) { /* не критично */ }
}

// ---------- Главный цикл ----------
async function main() {
  if (!TOKEN) { console.error("Задайте BOT_TOKEN"); process.exit(1); }
  if (!VENDOR_OAUTH) { console.error("Задайте VENDOR_OAUTH (токен кабинета) в env"); process.exit(1); }
  if (!VENDOR_PARTNER_ID) { console.error("Задайте VENDOR_PARTNER_ID в env"); process.exit(1); }
  if (!CHAT_ALERT && !CHAT_ORDERS) { console.error("Задайте CHAT_ALERT_ID и/или CHAT_ORDERS_ID"); process.exit(1); }

  const seen = loadSeen();
  let authWarned = false; // чтобы не спамить предупреждением о токене

  console.log("Vendor-поллер запущен, интервал", POLL_INTERVAL_MS, "ms");
  console.log("activeURL:", ACTIVE_URL);

  async function tick() {
    let data;
    try {
      data = await fetchActive();
    } catch (e) {
      console.error("vendor fetch err:", e.message);
      saveDiag({ ts: new Date().toISOString(), ok: false, error: String(e.message || e) });
      // сеть упала (не авторизация) — логируем в лог-чат и пропускаем тик
      await logError("Ошибка сети при запросе к кабинету Яндекс:\n" + e.message);
      return;
    }

    if (data.authFail) {
      console.error("vendor auth FAIL, status", data.status);
      saveDiag({ ts: new Date().toISOString(), ok: false, authFail: true, status: data.status });
      if (!authWarned) {
        authWarned = true;
        await tgSend(CHAT_ADMIN,
          "⚠️ Яндекс: доступ к кабинету потерян (токен протух или лимит).\n" +
          "Чтобы заказы продолжали приходить:\n" +
          "1) Открой vendor.yandex.ru и войди в аккаунт.\n" +
          "2) Скопируй свежий токен из DevTools (Network → /v2/active → заголовок x-oauth = Bearer y0__...).\n" +
          "3) На Render в Environment обнови VENDOR_OAUTH и перезапусти сервис.\n" +
          "Бот сам напишет, когда токен надо обновить в следующий раз.");
      }
      return;
    }

    // авторизация ок — сброс предупреждения
    authWarned = false;

    const list = collectOrders(data.json);
    let sentCount = 0;
    let changed = false;
    const seenBefore = seen.size;
    // Помощь при диагностике: структура ответа кабинета (что реально приходит)
    let respShape = {};
    if (data.json && typeof data.json === "object") {
      respShape.topKeys = Object.keys(data.json);
      respShape.hasOrdersByStatus = Array.isArray(data.json.orders_by_status);
      respShape.isArray = Array.isArray(data.json);
      if (respShape.hasOrdersByStatus) {
        respShape.groups = data.json.orders_by_status.map(g => ({ status: g.status, n: Array.isArray(g.orders) ? g.orders.length : 0 }));
        // снять имена ключей первого заказа (без значений — не светим персональные данные)
        for (const g of data.json.orders_by_status) {
          if (Array.isArray(g.orders) && g.orders.length) {
            const o = g.orders[0];
            respShape.firstOrderKeys = Object.keys(o);
            respShape.firstOrderStatus = g.status;
            // временно: полная структура первого заказа для доводки парсинга (типы и размеры полей)
            respShape.firstOrderShape = {};
            for (const k of Object.keys(o)) {
              const v = o[k];
              if (v === null) respShape.firstOrderShape[k] = "null";
              else if (Array.isArray(v)) respShape.firstOrderShape[k] = "array[" + v.length + "]";
              else if (typeof v === "object") respShape.firstOrderShape[k] = "object:" + Object.keys(v).join(",");
              else respShape.firstOrderShape[k] = typeof v;
            }
            break;
          }
        }
      }
      else if (data.json.orders && Array.isArray(data.json.orders)) respShape.ordersIsArray = true, respShape.ordersN = data.json.orders.length;
    }
    for (const item of list) {
      if (seen.has(item.id)) continue; // уже видели
      seen.add(item.id);
      changed = true;
      // уведомляем о любом ранее не виденном заказе
      if (CHAT_ALERT) await tgSend(CHAT_ALERT, "‼️ Яндекс ‼️", CHAT_ALERT_THREAD);
      if (CHAT_ORDERS) await tgSend(CHAT_ORDERS, formatOrder(item.order), CHAT_ORDERS_THREAD);
      sentCount++;
    }
    if (changed) saveSeen();

    saveDiag({
      ts: new Date().toISOString(),
      ok: true,
      httpStatus: data.status,
      respShape,
      ordersTotal: list.length,
      orderIds: list.map(x => x.id),
      newlySent: sentCount,
      seenCount: seen.size,
      seenBefore: seenBefore,
      alertChat: CHAT_ALERT,
      alertThread: CHAT_ALERT_THREAD || null,
      ordersChat: CHAT_ORDERS,
      ordersThread: CHAT_ORDERS_THREAD || null
    });

    console.log(new Date().toISOString(), "orders seen:", list.length, "sent:", sentCount);
  }

  // первый тик сразу
  await tick();
  setInterval(tick, POLL_INTERVAL_MS);
}

main().catch(e => { console.error("FATAL", e); process.exit(1); });