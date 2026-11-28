#!/usr/bin/env bash
# Запуск для Render Web Service: health-сервер + бот + поллер заказов параллельно.
# ЗАПУСК БЕЗ ОБЫЧНОГО node? НА RENDER node установлен штатно (engines: >=18). Не менять!
set -e
echo "Starting health server + bot + vendor-poller..."
node health.cjs &
HPID=$!
node bot.cjs &
BPID=$!
node vendor-poller.cjs &
VPID=$!
echo "Running: health=$HPID bot=$BPID poller=$VPID"
# ждём любой процесс — если один упадёт, Render перезапустит сервис
wait -n 2>/dev/null || wait