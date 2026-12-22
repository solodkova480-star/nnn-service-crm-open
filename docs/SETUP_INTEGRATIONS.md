# Что включить руками (нужны аккаунты владельца)

Код под эти вещи уже в проекте и молчит, пока нет ключей. Ниже — что сделать,
чтобы заработало. Все переменные добавлять в Vercel **и в production, и в
preview**: боевой деплой промоутится из preview-сборки.

## 1. Миграции Supabase (5 минут, обязательно)

Supabase → проект `your-project` → SQL Editor. Выполните по очереди:

| Файл | Что |
|---|---|
| `supabase/migrations/202609150001_payment_refunds.sql` | возвраты клиентам |
| `supabase/migrations/202609150002_job_ratings.sql` | оценки после замены |
| `supabase/migrations/202609150003_container_sale_price.sql` | ценник на таре при приходе |
| `supabase/migrations/202609150004_job_inspections.sql` | чек-лист осмотра механика |
| `supabase/migrations/202609150005_customer_outreach.sql` | журнал рассылок по сегментам |
| `supabase/migrations/202609150006_product_canister_price.sql` | своя цена литра из канистры во вкладке «Цены» |
| `supabase/migrations/202609160001_oil_sale_returns.sql` | возврат продажи со склада |

Код создаёт эти таблицы и на лету при первом обращении, но миграции — правильный путь:
без них `supabase/maintenance/report.sql` упадёт на несуществующей таблице.

## 2. Вечерняя сводка и алерты (уже работают, если есть Wappi)

- Кабинет владельца → Настройки → телефон владельца для алертов, галочка
  «Вечерняя сводка в 20:00». Кнопка «Прислать сводку за сегодня» — проверить.
- Крон в `vercel.json`: `0 15 * * *` UTC = 20:00 Алматы. Vercel сам подставит
  `Authorization: Bearer CRON_SECRET` — переменная `CRON_SECRET` уже задана
  для напоминаний.

## 3. Бэкап базы

Настройте регулярный `pg_dump` в закрытое хранилище. Не храните дампы в артефактах публичного репозитория: их сможет скачать любой.

## 4. Sentry (группировка ошибок, 15 минут)

1. sentry.io → Create project → Next.js → скопировать DSN.
2. `vercel env add SENTRY_DSN production` и `vercel env add SENTRY_DSN preview`.
3. Redeploy. Всё, что попадает в «Ошибки системы» в кабинете, начнёт уходить
   и в Sentry (без SDK — одним HTTP-запросом, `src/lib/external-error-sink.server.ts`).

## 5. Kaspi Pay API (нужен договор с Kaspi)

Даст: QR на оплату конкретного заказа из приёмки, автоматическое подтверждение
платежа, возврат из CRM, сверку кассы Kaspi с CRM.

1. kaspi.kz/merchantcabinet → заявка на Kaspi Pay API / QR-платежи (БИН, реквизиты, торговая точка).
2. Kaspi выдаст ApiKey, OrganizationBin, TradePointId, адрес API.
3. `vercel env add` для `KASPI_PAY_API_URL`, `KASPI_PAY_API_KEY`,
   `KASPI_PAY_ORGANIZATION_BIN`, `KASPI_PAY_TRADEPOINT_ID` (production и preview).
4. Сказать мне — подключу вызовы из `src/lib/integrations/kaspi-pay.server.ts`
   в приёмку и возвраты, сверю поля по документации Kaspi.

## 6. ОФД — Webkassa (нужны ЭЦП и договор с ОФД)

Даст: фискальный чек уходит из CRM при оплате и при возврате, касса в CRM и в ОФД совпадают.

1. webkassa.kz → регистрация ККМ на ИП/ТОО.
2. В кабинете Webkassa: API-ключ, логин/пароль кассира, номер кассы.
3. `vercel env add` для `WEBKASSA_API_URL`, `WEBKASSA_API_KEY`, `WEBKASSA_LOGIN`,
   `WEBKASSA_PASSWORD`, `WEBKASSA_CASHBOX` (production и preview).
4. Сказать мне — подключу `src/lib/integrations/fiscal-receipt.server.ts` к оплате и возвратам.

## 7. Staging (отдельный бой для проверки)

Сейчас проверка — preview-деплой на боевой базе. Чтобы гонять новое на копии:

1. Supabase → New project (`nnn-service-staging`), применить `supabase/migrations/*.sql` по порядку.
2. Vercel → Settings → Environments → создать окружение `staging` с ветки `staging`,
   переменные — как у production, но `DATABASE_URL` от нового проекта и свой `WAPPI_*`
   (или без Wappi — сообщения тогда не уходят).
3. Ветка `staging` в git; пуш в неё — отдельный URL.
