# Боевой образ NNN SERVICE.
#
# Зачем он вообще появился. На serverless каждая функция живёт секунды, а
# соединение с базой — дольше, и они постоянно расходятся: пулер закрывает
# сокет, функция об этом не знает и получает «сервер не отвечает». Механик у
# машины видел ошибку при сканировании QR, владелец — пустой кабинет. На
# постоянном сервере процесс живёт всегда, пул соединений держится открытым, и
# расходиться нечему.
#
# Сборка идёт в два этапа: в первом ставятся инструменты компиляции для
# нативных модулей (better-sqlite3, canvas для разбора техпаспортов), во второй
# уезжает только готовый сервер — образ остаётся лёгким.

# ---------------------------------------------------------------- сборка
FROM node:22-bookworm-slim AS builder

# Нативные модули собираются из исходников: без этих пакетов упадёт установка.
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Сначала манифесты: пока они не менялись, слой с зависимостями берётся из
# кеша и пересборка занимает секунды вместо минут.
COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# Сборка не должна молча уехать на боевую базу: переменные подставляются при
# запуске контейнера, а не вшиваются в образ.
ENV NEXT_TELEMETRY_DISABLED=1
# Потолок памяти сборщика. На машине с четырьмя гигабайтами Node по умолчанию
# считает, что свободна почти вся память, разгоняет кучу и получает отказ от
# ядра — сборка обрывается без внятной причины. Полтора гигабайта хватает, и
# рядом остаётся место для Postgres с Redis, которые уже работают.
ENV NODE_OPTIONS=--max-old-space-size=1536
RUN npm run build

# ---------------------------------------------------------------- запуск
FROM node:22-bookworm-slim AS runner

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates tini \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000

# Приложение работает не от root: если кто-то пролезет через уязвимость в
# зависимости, он окажется в контейнере с правами обычного пользователя.
RUN groupadd --system --gid 1001 nnn && useradd --system --uid 1001 --gid nnn nnn

COPY --from=builder --chown=nnn:nnn /app/.next/standalone ./
COPY --from=builder --chown=nnn:nnn /app/.next/static ./.next/static
COPY --from=builder --chown=nnn:nnn /app/public ./public

USER nnn
EXPOSE 3000

# tini присматривает за процессом: сигнал остановки доходит до Node, и сервер
# успевает закрыть соединения, а не обрывается на полуслове.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server.js"]
