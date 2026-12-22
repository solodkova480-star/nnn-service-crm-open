#!/bin/bash
# Обновление CRM на своём сервере.
#
#   cd /opt/nnn-crm && bash deploy.sh
#
# Почему не просто `docker compose up -d --build`. На машине с четырьмя
# гигабайтами сборка Next.js занимает почти всю память. Если в этот момент
# рядом работает прежняя копия приложения, памяти не хватает, и ядро убивает
# самого тяжёлого — то есть Postgres, вместе с открытыми сменами и приёмкой.
# Скрипт освобождает память перед сборкой и возвращает всё на место после.
#
# База и кэш при этом не останавливаются: их данные никуда не деваются, а
# посетители видят страницу Caddy «сервис обновляется» секунд сорок.

set -euo pipefail
cd "$(dirname "$0")"

say() { printf '\n\033[1;32m==> %s\033[0m\n' "$1"; }
fail() { printf '\n\033[1;31m!!! %s\033[0m\n' "$1" >&2; exit 1; }

[ -f .env ] || fail "Нет файла .env — заполните его по .env.example"

# ---------------------------------------------------------------- код
say "Забираю свежий код"
BEFORE="$(git rev-parse --short HEAD)"
git pull --ff-only
AFTER="$(git rev-parse --short HEAD)"
if [ "$BEFORE" = "$AFTER" ]; then
  say "Код не менялся ($AFTER) — пересобираю на случай правок в .env"
else
  say "Код обновлён: $BEFORE → $AFTER"
fi

# ---------------------------------------------------------------- память
say "Освобождаю память под сборку"
# Останавливаем именно приложение: пока оно стоит, его гигабайт свободен для
# сборщика. База и Redis продолжают работать — им памяти и так хватает.
docker compose stop app cron 2>/dev/null || true

AVAILABLE_MB="$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)"
SWAP_MB="$(awk '/SwapTotal/ {print int($2/1024)}' /proc/meminfo)"
say "Свободно памяти: ${AVAILABLE_MB} МБ, подкачки: ${SWAP_MB} МБ"
if [ "$SWAP_MB" -lt 1024 ] && [ "$AVAILABLE_MB" -lt 2500 ]; then
  fail "Мало памяти и нет подкачки — сборка оборвётся. Запустите server-setup.sh"
fi

# ---------------------------------------------------------------- сборка
say "Собираю образ (несколько минут)"
docker compose build app

# ---------------------------------------------------------------- запуск
say "Поднимаю сервис"
docker compose up -d

# ---------------------------------------------------------------- проверка
say "Проверяю, что сервис ответил"
# Приложению дают до двух минут: первый запуск после сборки прогревает Next.js
# и проверяет схему базы.
for attempt in $(seq 1 24); do
  if docker compose exec -T app node -e "fetch('http://127.0.0.1:3000/api/health').then(async r=>{const b=await r.json();console.log(JSON.stringify(b));process.exit(r.ok?0:1)}).catch(e=>{process.exit(1)})" 2>/dev/null; then
    say "Сервис работает"
    break
  fi
  if [ "$attempt" -eq 24 ]; then
    printf '\n\033[1;31m!!! Сервис не ответил за две минуты. Журнал:\033[0m\n' >&2
    docker compose logs --tail 40 app >&2
    exit 1
  fi
  sleep 5
done

# ---------------------------------------------------------------- уборка
say "Убираю старые образы"
# Сорок гигабайт диска кончаются быстрее, чем кажется: каждый слой прежних
# сборок остаётся лежать. Недельный запас храним — на случай откáта.
docker image prune -af --filter 'until=168h' > /dev/null 2>&1 || true
docker builder prune -af --filter 'until=168h' > /dev/null 2>&1 || true

say "Готово"
docker compose ps
df -h / | tail -1
