# Шаблон Telegram-бота доставки (deploy на Render)

Готовый каркас: **bot.cjs** (персистентный offset, env-секреты, /id) + **health.cjs** + **start.sh** (фоновые процессы) + **package.json** + **.gitignore** + **.env.example**.

## Быстрый старт (новый чат, минимум осмотра)

### 1. Бот у @BotFather
`/newbot` → имя → юзернейм с `bot`. Получи токен `BOT_TOKEN`.
Если бот должен читать обычные сообщения из группы: **@BotFather → /mybots → Bot Settings → Group Privacy → Turn off**. При «молчании» — вывести из группы и добавить заново.

### 2. Конфигурация
- Скопируй `.env.example` → `.env` и впиши `BOT_TOKEN`. Это для локального прогона.
- На Render (п.4) те же переменные добавить в Environment: `BOT_TOKEN` (+ опциональный `CHAT_LOG_ID`).

### 3. Логика доставки
- В `bot.cjs` функция `handleIncoming(text, chatId)` — СЮДА вписывать парсер заказов.
- `sendLog(text, chatId)` отправляет ответ в `CHAT_LOG_ID` если задан, иначе в исходный чат.

### 4. Деплой на Render (Free)
1. Сделай git-репозиторий из этой папки и запушь на GitHub (auth — Windows Credential Manager, просто `git push`; `.env` и секреты уже в `.gitignore`).
2. Render → **New → Web Service → подключить репозиторий**.
   - Build Command: оставить пустым.
   - Start Command: `./start.sh` (он уже в package.json как `start`).
3. **Environment → Add variable** → `BOT_TOKEN` (и `CHAT_LOG_ID` при необходимости) → **Save, rebuild, and deploy**.
4. Render сам выдаст `PORT` — health слушает его (не задавай свой порт).

### 5. Чтобы не засыпал
- В **UptimeRobot** добавь монитор на `https://<app>.onrender.com/`, интервал **5 минут** → статус `Up`, сервис всегда бодрствует.

### 6. Проверка
- Открой health-URL: страница покажет `api.telegram.org доступен` ✅ и версию.
- Напиши боту `/id` — вернёт id чата (нужно для настройки `CHAT_LOG_ID`).

## Нюансы
- Секреты только в env, в коде их нет.
- Персистентный offset в `.bot.offset` — на перезапусках не дублирует.
- TZ Render = UTC; если бот работает со временем — переводить явно (+03:00 Москва).
- Из локальной сети пользователя `api.telegram.org` таймаутит — локальный тест только при VPN; на Render доступ есть.