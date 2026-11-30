// ПОЛЛЕР ЗАКАЗОВ ЯНДЕКС ЕДЫ (без официального API, через внутренний API кабинета vendor.yandex.ru)
//
// Идея: повторяет именно то, что делает браузер кабинета после входа — дёргает внутренние
// endpoint'ы. Официальный токен Яндекса не нужен: используется OAuth-токен Яндекс ID
// (заголовок x-oauth), который вставляется в env.
//
// Как работает:
//  1. Каждые POLL_INTERVAL_MS (по умолч. 30с) делает GET /v2/active.
//  2. Для каждого заказа при необходимости дёргает детальный endpoint
//     GET /v1/order?order_nr=<id> — оттуда берём ПОЗИЦИИ (названия, кол-во, цена, вес).
//  3. Помнит для каждого заказа его последний статус (файл .seen-orders).
//  4. Новый заказ:
//       - в CHAT_ALERT_ID  -> короткое "‼️ Яндекс: новый заказ ‼️" (ТОЛЬКО об этом)
//       - в CHAT_ORDERS_ID -> полный заказ со составом (это и есть «чат доставки»)
//     Смена статуса ранее виденного заказа (accepted -> ready -> ...):
//       - в CHAT_ALERT_ID  -> НИЧЕГО (общий чат не получает статусы, только «новый заказ»)
//       - в CHAT_ORDERS_ID -> короткое "‼️ Яндекс: <статус> ‼️" + номер заказа
//  5. Если токен протух (401/403/редирект на вход) -> пишет САМ в CHAT_ADMIN_ID,
//     что нужно вставить свежий токен в env (и только один раз, без спама).

// ENV:
//  BOT_TOKEN          — токен Telegram-бота (тот же, что у bot.cjs)
//  CHAT_ALERT_ID      — «общий» чат: сюда идёт ТОЛЬКО короткое "‼️ Яндекс: новый заказ ‼️"
//  CHAT_ORDERS_ID     — «чат доставки»: сюда идёт полный заказ + короткие смены статуса
//  CHAT_ORDERS_THREAD_ID — (опц.) в форумных группах — id темы, куда слать полный заказ
//  CHAT_ALERT_THREAD_ID   — (опц.) в форумных группах — id темы, куда слать короткие уведомления
//  CHAT_ADMIN_ID      — лог-чат: бот пишет сюда ТЕХНИЧЕСКИЕ сообщения (токен протух,
//                       ошибки сети/Telegram). СЛУЖЕБНАЯ почта, отдельно от чатов с людьми.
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
const BASE_API = VENDOR_API_URL + "/4.0/restapp-front/eats-restapp-orders";
const ACTIVE_URL = BASE_API + "/v2/active";
const ORDER_URL = BASE_API + "/v1/order"; // детальная карточка заказа: ?order_nr=<id>
const SEEN_FILE = __dirname + "/.seen-orders";
// Диагностика: поллер пишет сюда итог каждого тика, health-сервер отдаёт его на /diag.
const DIAG_FILE = __dirname + "/.poller-diag.json";

const fs = require("fs");

// Состояние: карта orderNr -> последний виденный статус.
// Список строк переживает выход из формата ["id","id2"] → станет картой при первом тике.
function loadSeen() {
  const map = {};
  try {
    const data = JSON.parse(fs.readFileSync(SEEN_FILE, "utf8"));
    if (Array.isArray(data)) {
      // старая версия — просто список id. Об NP заказ помним как "", статус узнаем на 1-м тике.
      for (const id of data) map[String(id)] = "";
    } else if (data && typeof data === "object") {
      for (const k of Object.keys(data)) map[k] = String(data[k] || "");
    }
  } catch (e) { /* нет файла */ }
  return map;
}
function saveSeen(map) {
  // cap на размер карты, чтобы файл не рос бесконечно
  const keys = Object.keys(map);
  if (keys.length > 10000) {
    for (const k of keys.slice(0, keys.length - 10000)) delete map[k];
  }
  try { fs.writeFileSync(SEEN_FILE, JSON.stringify(map)); } catch (e) { /* не критично */ }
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

// ---------- HTTP к кабинету ----------
function cabHeaders() {
  return {
    "accept": "application/json, text/plain, */*",
    "x-oauth": "Bearer " + VENDOR_OAUTH,
    "x-partner-id": VENDOR_PARTNER_ID,
    "x-platform": "restapp_web_desktop",
    "x-app-version": process.env.VENDOR_APP_VERSION || "1.169.0",
    "x-language": "ru",
    "x-device-id": "web_device_id",
    "referer": VENDOR_API_URL + "/active",
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150 Safari/537.36"
  };
}
async function cabGet(url, wantJson /* bool */) {
  const res = await fetch(url, {
    method: "GET",
    headers: cabHeaders(),
    signal: AbortSignal.timeout(15000)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  const authFail = res.status === 401 || res.status === 403 || (wantJson && res.status >= 400 && json === null);
  return { ok: res.ok, status: res.status, text, json, authFail };
}

// ---------- Парсинг заказа ----------
function num(s) {
  const n = Number(s);
  return isFinite(n) ? n : null;
}

// Форматируем ПОЛНЫЙ заказ (новый): статус, состав, суммы, время.
function formatOrder(detail) {
  if (!detail || typeof detail !== "object") return "(пустой заказ)";
  const id = detail.order_nr || detail.orderNr || detail.id || "";
  const status = detail.status || "";
  const deliveryStatus = detail.delivery_status || "";
  const lines = [];
  lines.push("📦 Новый заказ" + (id ? " " + id : ""));
  lines.push("────────────────");

  if (status) lines.push("🔄 Статус: " + status + (deliveryStatus ? " (" + deliveryStatus + ")" : ""));

  // состав
  if (Array.isArray(detail.items) && detail.items.length) {
    lines.push("🧾 Состав:");
    const curSign = (detail.currency && (detail.currency.sign || detail.currency.text)) || "";
    for (const it of detail.items) {
      const name = it.name || it.title || "—";
      const qty = it.quantity !== undefined && it.quantity !== null ? it.quantity : "";
      let price = "";
      if (it.sum !== undefined && it.sum !== null) price = " · " + it.sum + (curSign || "");
      let unit = "";
      if (it.weight) unit = " (" + it.weight + ")";
      if (qty !== "" && qty !== 1) {
        lines.push(" • " + name + unit + " ×" + qty + price);
      } else {
        lines.push(" • " + name + unit + price);
      }
      // модификаторы/допы (options) — например «омлет + сосиска»
      if (Array.isArray(it.options) && it.options.length) {
        for (const opt of it.options) {
          const oname = opt.name || "";
          if (!oname) continue;
          const oqty = opt.quantity !== undefined && opt.quantity !== null ? opt.quantity : "";
          let oprice = "";
          if (opt.sum !== undefined && opt.sum !== null) oprice = " · " + opt.sum + (curSign || "");
          const oline = oqty !== "" && oqty !== 1 ? " ×" + oqty : "";
          lines.push("     ↳ " + oname + oline + oprice);
        }
      }
    }
  } else {
    const countLine = detail.items_count !== undefined && detail.items_count !== null
      ? ": " + detail.items_count : "";
    lines.push("🧾 Позиций" + countLine);
  }

  // место (ресторан) — только название, если есть
  if (detail.place && detail.place.name) lines.push("🏪 " + detail.place.name);

  // сумма
  const sum = detail.sum;
  if (sum !== undefined && sum !== null) {
    let currencyText = "";
    const cur = detail.currency;
    if (cur && typeof cur === "object" && cur.text) currencyText = " " + cur.text;
    else if (cur && typeof cur === "object" && cur.code) currencyText = " " + cur.code;
    lines.push("💰 Сумма: " + sum + currencyText);
  }

  // время доставки
  const arrive = detail.courier_approximate_arrival_time || detail.end_date;
  const ld = detail.localized_dates;
  if (ld && ld.approximate_arrival_time) lines.push("🕒 К курьеру: " + ld.approximate_arrival_time);
  else if (ld && ld.end_date) lines.push("🕒 К: " + ld.end_date);
  else if (arrive) lines.push("🕒 К: " + arrive);

  // клиент/адрес: в детальной карточке нет телефона/адреса клиента, но есть ресторан и кол-во персон
  if (detail.count_persons) lines.push("👥 Персон: " + detail.count_persons);

  const created = detail.created_at || (detail.localized_dates && detail.localized_dates.created_at);
  if (created) lines.push("⏱ Создан: " + created);

  return lines.join("\n");
}

// Короткое сообщение о СМЕНЕ статуса ранее виденного заказа (только в чат доставки).
// Формат — алерт «‼️ Яндекс: <статус> ‼️» + номер заказа (иначе в чате с несколькими
// заказами непонятно, о каком речь). Позиции не повторяем.
function formatStatusChange(detail) {
  const id = detail.order_nr || detail.orderNr || detail.id || "";
  const status = detail.status || "";
  const label = statusLabel(status);
  const lines = [];
  if (label) lines.push("‼️ Яндекс: " + label + " ‼️");
  else if (status) lines.push("‼️ Яндекс: " + status + " ‼️");
  if (id) lines.push("Заказ " + id);
  return lines.join("\n");
}

// человеко-читаемый короткий статус для алерта
function statusLabel(st) {
  if (!st) return "";
  const map = {
    "new":            "новый",
    "accepted":       "принят",
    "prep_queued":    "в очереди на готовку",
    "preparation":    "готовим",
    "cooking":        "готовим",
    "ready":          "готов",
    "in_delivery":    "у курьера",
    "taken_by_courier": "передан курьеру",
    "courier_here":   "курьер на месте",
    "delivering":     "везём",
    "delivered":      "доставлен",
    "released":       "завершён",
    "cancelled":      "отменён",
    "canceled":       "отменён"
  };
  return map[st] || st;
}

// собираем все заказы из orders_by_status
function collectOrders(payload) {
  const list = [];
  if (payload && Array.isArray(payload.orders_by_status)) {
    for (const group of payload.orders_by_status) {
      if (Array.isArray(group.orders)) {
        for (const o of group.orders) {
          const id = pick(o, ["id", "orderId", "eatsId", "order_nr", "orderNr", "orderNumber"]);
          if (id) list.push({ id: String(id), order: o, status: group.status });
        }
      }
    }
  } else if (Array.isArray(payload)) {
    for (const o of payload) {
      const id = pick(o, ["id", "orderId", "eatsId", "order_nr", "orderNr", "orderNumber"]);
      if (id) list.push({ id: String(id), order: o, status: o.status });
    }
  }
  return list;
}
function pick(obj, keys) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
}

function saveDiag(obj) {
  try { fs.writeFileSync(DIAG_FILE, JSON.stringify(obj)); } catch (e) { /* не критично */ }
}

// Внешний (невидимый снаружи) магик-префикс endpoint'а деталей: 
// фактически GET /v1/order?order_nr=<id>. Проверено на тестовом заказе 261128-5186733 (статус released / items).
async function fetchOrderDetail(orderNr) {
  const r = await cabGet(ORDER_URL + "?order_nr=" + encodeURIComponent(orderNr), true);
  if (r.ok && r.json) return r.json;
  return null; // не нашли детали — вернём карточку из active
}

// ---------- Главный цикл ----------
async function main() {
  if (!TOKEN) { console.error("Задайте BOT_TOKEN"); process.exit(1); }
  if (!VENDOR_OAUTH) { console.error("Задайте VENDOR_OAUTH (токен кабинета) в env"); process.exit(1); }
  if (!VENDOR_PARTNER_ID) { console.error("Задайте VENDOR_PARTNER_ID в env"); process.exit(1); }
  if (!CHAT_ALERT && !CHAT_ORDERS) { console.error("Задайте CHAT_ALERT_ID и/или CHAT_ORDERS_ID"); process.exit(1); }

  const seen = loadSeen(); // Map<orderNr, lastStatus>
  let authWarned = false; // чтобы не спамить предупреждением о токене

  console.log("Vendor-поллер запущен, интервал", POLL_INTERVAL_MS, "ms");
  console.log("activeURL:", ACTIVE_URL);
  console.log("orderURL:", ORDER_URL);

  async function tick() {
    let data;
    try {
      data = await cabGet(ACTIVE_URL, true);
    } catch (e) {
      console.error("vendor fetch err:", e.message);
      saveDiag({ ts: new Date().toISOString(), ok: false, error: String(e.message || e) });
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

    try {
      // авторизация ок — сброс предупреждения
      authWarned = false;

      const list = collectOrders(data.json);
      let sentNew = 0;      // сколько новых заказов отправили
      let sentStatus = 0;   // сколько смен статуса отправили
      const seenBefore = Object.keys(seen).length;
      // Помощь при диагностике
      let respShape = {};
      if (data.json && typeof data.json === "object") {
        respShape.topKeys = Object.keys(data.json);
        respShape.hasOrdersByStatus = Array.isArray(data.json.orders_by_status);
        respShape.isArray = Array.isArray(data.json);
        if (respShape.hasOrdersByStatus) {
          respShape.groups = data.json.orders_by_status.map(g => ({ status: g.status, n: Array.isArray(g.orders) ? g.orders.length : 0 }));
          for (const g of data.json.orders_by_status) {
            if (Array.isArray(g.orders) && g.orders.length) {
              respShape.firstOrderKeys = Object.keys(g.orders[0]);
              respShape.firstOrderStatus = g.status;
              break;
            }
          }
        }
      }

      for (const item of list) {
        const prevStatus = seen[item.id] ?? null;
        // договорись о статусе: приоритет — статус из активной карточки группы,
        // но истинный статус в деталях. Сначала пробуем детали (там и позиции).
        let detail = null;
        try { detail = await fetchOrderDetail(item.id); } catch (e) { /* не критично */ }
        const curStatus = detail && detail.status ? detail.status : item.status;

        const isNew = prevStatus === null || prevStatus === undefined || seen[item.id] === undefined;

        if (isNew) {
          // первое появление заказа
          seen[item.id] = curStatus || "";
          // ОБЩИЙ чат — только «новый заказ» и всё.
          await tgSend(CHAT_ALERT, "‼️ Яндекс: новый заказ ‼️", CHAT_ALERT_THREAD);
          // ЧАТ ДОСТАВКИ — полный заказ со составом.
          const body = detail ? formatOrder(detail) : formatOrder(item.order);
          await tgSend(CHAT_ORDERS, body, CHAT_ORDERS_THREAD);
          sentNew++;
        } else if (curStatus && prevStatus !== curStatus) {
          // смена статуса ранее виденного заказа — короткое сообщение, ТОЛЬКО в чат доставки
          // (общий чат статусами не спамим). Позиции не повторяем.
          seen[item.id] = curStatus;
          const body = detail ? formatStatusChange(detail) : formatStatusChange(item.order);
          await tgSend(CHAT_ORDERS, body, CHAT_ORDERS_THREAD);
          sentStatus++;
        }
        // else: статус не менялся — ничего не шлём
      }

      saveSeen(seen);

      saveDiag({
        ts: new Date().toISOString(),
        ok: true,
        httpStatus: data.status,
        respShape,
        ordersTotal: list.length,
        orderIds: list.map(x => x.id),
        newlySent: sentNew,
        statusSent: sentStatus,
        seenCount: Object.keys(seen).length,
        seenBefore: seenBefore,
        alertChat: CHAT_ALERT,
        alertThread: CHAT_ALERT_THREAD || null,
        ordersChat: CHAT_ORDERS,
        ordersThread: CHAT_ORDERS_THREAD || null
      });

      console.log(new Date().toISOString(), "orders seen:", list.length, "new:", sentNew, "statusChange:", sentStatus);
    } catch (e) {
      console.error("tick processing err:", e && e.stack || e);
      saveDiag({ ts: new Date().toISOString(), ok: false, error: String(e && e.message || e) });
    }
  }

  // первый тик сразу
  await tick();
  setInterval(tick, POLL_INTERVAL_MS);
}

main().catch(e => { console.error("FATAL", e); process.exit(1); });