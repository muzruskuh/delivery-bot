// Мини-HTTP-сервер для Render: держит сервис живым и отвечает на проверки.
// Render ожидает, что Web Service слушает PORT (из env, выдаёт Render сам).
const http = require("http");
const PORT = process.env.PORT || 10000;
const TOKEN = process.env.BOT_TOKEN || "";
const VER = "v1.0.0"; // маркер версии — меняй при передеплое, виден в health

async function checkTelegram() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch("https://api.telegram.org/bot" + TOKEN + "/getMe", { signal: ctrl.signal });
    clearTimeout(t);
    const j = await r.json();
    return { ok: r.ok, status: r.status, body: j };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  if (req.url === "/ping" || req.url === "/") {
    const t = await checkTelegram();
    const parts = [];
    parts.push("<h1>Бот доставки</h1>");
    parts.push("<p>Версия: " + VER + "</p>");
    parts.push("<p>Время сервера: " + new Date().toISOString() + "</p>");
    if (t.ok) {
      parts.push("<p style='color:green'>✅ api.telegram.org доступен</p>");
      parts.push("<pre>" + JSON.stringify(t.body, null, 2) + "</pre>");
    } else {
      parts.push("<p style='color:red'>❌ api.telegram.org НЕ доступен</p>");
      parts.push("<pre>" + JSON.stringify(t, null, 2) + "</pre>");
    }
    parts.push("<p><a href='/'>обновить</a></p>");
    res.end(parts.join("\n"));
  } else {
    res.statusCode = 404;
    res.end("not found");
  }
});

server.listen(PORT, () => console.log("health server on port " + PORT));