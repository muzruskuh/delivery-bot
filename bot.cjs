// ТЕЛЕГРАМ-БОТ ДОСТАВКИ (шаблон, готов к доработке).
// Деплой: Render Web Service + UptimeRobot. Подробности и схема — в bot-deploy-guide.md (папка Chat-12).
//
// Проверенные наработки, перенесённые сюда:
//  - персистентный offset (переживает перезапуск Render, не плодит дубли, не теряет сообщения)
//  - секреты НЕ в коде: токен и настройки читаются из env (.env локально / Environment в Render)
//  - команда /id — вернуть id чата (удобно при настройке целевых чатов)
//  - /start — приветствие
//
// Что доработать под задачу доставки:
//  - handleIncoming(text, chatId) — текущая заготовка. Сюда вписать разбор заказа:
//    товары, адрес, телефон, время, признак платной/бесплатной и т.п.
//  - общение в личных чатах / одной группе; если нужно несколько чатов — добавить env-иды.

const TOKEN = process.env.BOT_TOKEN || "";
const API = "https://api.telegram.org/bot" + TOKEN;
// Служебный лог-чат: сюда бот пишет результаты, чтобы не засорять общий чат.
const CHAT_LOG_ID = Number(process.env.CHAT_LOG_ID || 0);

const fs = require("fs");
const OFFSET_FILE = __dirname + "/.bot.offset";

function loadOffset() {
  try { return Number(fs.readFileSync(OFFSET_FILE, "utf8")) || 0; }
  catch (e) { return 0; }
}
function saveOffset(v) {
  try { fs.writeFileSync(OFFSET_FILE, String(v)); } catch (e) { /* не критично */ }
}

async function tg(method, payload) {
  const r = await fetch(API + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload || {})
  });
  const j = await r.json();
  if (!j.ok) throw new Error("TG " + method + ": " + (j.description || "err"));
  return j.result;
}

// Отправить сообщение: в лог-чат (если задан), иначе в исходный чат.
// threadId — в форумных группах отвечаем в ту же тему, чтобы не ловить TOPIC_CLOSED.
async function sendLog(text, fallbackChatId, threadId) {
  const target = CHAT_LOG_ID || fallbackChatId;
  if (!target) return;
  console.log("sendLog -> " + target + ": " + text.split("\n")[0]);
  const payload = { chat_id: target, text };
  if (threadId) payload.message_thread_id = threadId;
  await tg("sendMessage", payload).catch((e) => console.log("sendLog ERR " + e.message));
}

// ===== ЛОГИКА ОТВЕТОВ =====
// Бот НЕ читает и НЕ пересылает обычные сообщения из чатов — он только присылает
// уведомления о доставке (этим занимается vendor-poller.cjs). Здесь обрабатываются
// только явные служебные команды. Для всего остального возвращаем false (молча),
// то есть бот игнорирует произвольный текст и ничего в чат не пишет.
// Возвращает false, если обработано «молча» (не отвечать), либо строку-ответ в лог-чат.
async function handleIncoming(text, chatId) {
  const txt = (text || "").trim().toLowerCase();

  if (/^(старт|start|меню)/.test(txt)) {
    return "Бот доставки. Присылает уведомления о новых заказах. Команда /help — справка.";
  }
  if (/^(хелп|help|помощь|команды)/.test(txt)) {
    return "Команды:\n/start — приветствие\n/id — id этого чата\n\nОбычные сообщения бот не читает и не пересылает — он только присылает уведомления о доставке.";
  }

  // Всё, что не является командой, игнорируем молча: бот не должен отвечать на
  // произвольный текст и тем более пересылать его в чат.
  return false;
}
// ===== КОНЕЦ ЛОГИКИ ОТВЕТОВ =====

async function main() {
  if (!TOKEN) { console.error("Задайте BOT_TOKEN в .env"); process.exit(1); }
  console.log("Бот доставки запущен (polling). Выход — Ctrl+C");
  let offset = loadOffset();
  console.log("offset старта:", offset);
  while (true) {
    let updates;
    try {
      updates = await tg("getUpdates", { offset, timeout: 30 });
    } catch (e) {
      console.error("getUpdates error:", e.message);
      await new Promise(r => setTimeout(r, 3000));
      continue;
    }
    for (const u of updates) {
      // фиксируем прогресс ДО обработки — при сбое не повторяем
      offset = u.update_id + 1;
      saveOffset(offset);
      if (!u.message || !u.message.text) continue;
      const chatId = u.message.chat.id;
      try {
        const txt = u.message.text.trim();
        const threadId = u.message.message_thread_id; // в форумных группах — какая тема
        if (/^\/id\b/i.test(txt)) {
          const payload = { chat_id: chatId, text: "ID этого чата: " + chatId };
          if (threadId) payload.message_thread_id = threadId;
          await tg("sendMessage", payload);
          continue;
        }
        const reply = await handleIncoming(u.message.text, chatId);
        if (reply !== false) await sendLog(reply, chatId, threadId);
      } catch (e) {
        console.error("handle ERR:", e.message);
      }
    }
  }
}

main().catch(e => { console.error("FATAL", e); process.exit(1); });