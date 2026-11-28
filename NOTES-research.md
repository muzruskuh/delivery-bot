# Исследование: как получать заказы Яндекс Еды без официального токена

## Итог: официальный API недоступен
Поддержка Яндекса отказала: отдельный «парсинг или отправку заказов» не настраивают, токен дают
только под полную интеграцию с CRM ресторана (через Поддержка → Настройка ресторана → Переключение
между интеграцией и приложением). → Официальный Retail API (POST /order и пр.) отпадает.

## Рабочий путь: внутренний API кабинета vendor.yandex.ru
Кабинет: https://vendor.yandex.ru — вход через Яндекс ID (OAuth, client_id cfe379f646f3446ea1e6bc43e1385e3f).
Аккаунт вендора: dommez / kolomna.go@gmail.com. Рестораны place_id 1979575 и 288711 (1 — на паузе).

### Endpoint активных заказов (внутренний, работает после входа)
GET https://vendor.yandex.ru/4.0/restapp-front/eats-restapp-orders/v2/active
Ответ:
{
  "orders_by_status": [
    { "status": "new",        "orders": [] },
    { "status": "accepted",   "orders": [] },
    { "status": "ready",      "orders": [] },
    { "status": "in_delivery","orders": [] }
  ]
}
Новый заказ появляется в status:"new".

### Заголовки авторизации запроса (браузер шлёт сам после входа)
x-oauth:         "Bearer y0__..."            (OAuth-токен Яндекс ID)
x-partner-id:    1a5de0da-df2a-4392-8a38-08dba5b99c98
x-platform:      restapp_web_desktop
x-app-version:   1.169.0
x-language:      ru
x-device-id:     web_device_id
+ cookie сессии (в нём продолжается авторизация)

### Статус на момент осмотра
Заказов нет (все orders пустые). Реальную структуру полей заказа (позиции, количество, адрес,
телефон) ещё НЕ сняли — её надо поймать на живом заказе. «История» грузится тем же endpoint /v2/active.

## Реализовано: vendor-poller.cjs
Создан **vendor-poller.cjs** — автономный поллер, который:
  - каждые POLL_INTERVAL_MS (по умолч. 30с) GET /v2/active;
  - сравнивает id заказов с .seen-orders (журнал виденных);
  - новый заказ: в CHAT_ALERT_ID шлёт "‼️Яндекс ‼️", в CHAT_ORDERS_ID — полный заказ;
  - при 401/403/не-JSON (токен протух) пишет САМ в CHAT_ADMIN_ID инструкцию по обновлению VENDOR_OAUTH (без спама);
  - структуру полей заказа пишет дефензивно (перебор типичных имён), реальные поля выверить на 1-м живом заказе.

ENV (см. .env.example): BOT_TOKEN, CHAT_ALERT_ID, CHAT_ORDERS_ID, CHAT_ADMIN_ID,
VENDOR_OAUTH (tело из x-oauth header идёт без префикса "Bearer " — код добавляет сам), VENDOR_PARTNER_ID,
POLL_INTERVAL_MS, VENDOR_API_URL, VENDOR_APP_VERSION.

start.sh теперь запускает health.cjs + bot.cjs + vendor-poller.cjs параллельно.

## План дальше
1. Поймать реальный заказ через /v2/active, снять структуру полей позиций/клиента.
2. Решить, как бот получает свежий x-oauth-токен удалённо (без живого браузера в офисе):
   - вариант A: сохранить токен, обновлять через coockie/refresh в кабинете;
   - вариант B: держать один headless-браузер (Render) с сохранённой сессией;
   - вариант C: человек один раз вставляет свежий токен в env когда протухает.
3. Реализовать поллер: GET /v2/active каждые ~30 сек, сравнивать новые orderId, слать
   в 2 чата Telegram (‼️Яндекс‼️ и полный заказ). Хост — Render (удалённо, без устройств в офисе).