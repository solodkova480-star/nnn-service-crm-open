-- Ключи запросов: защита продажи со склада и возвратов денег от повтора (30.09.2026, аудит BP-03/R6).
--
-- 19.09 продажа 27 л Vega Lube записалась дважды: ответ сервера не дошёл до
-- стойки, менеджер нажал «Продать» ещё раз. Теперь браузер присылает ключ
-- попытки, сервер записывает его в той же транзакции, что и продажу (или
-- возврат), и повтор с тем же ключом получает сохранённый ответ вместо второй
-- записи. Ключи живут неделю — код удаляет старые сам (вкладка с «нажмите
-- Продать ещё раз» может простоять до утра, и повтор должен узнать ключ).
--
-- Таблица новая и маленькая; код заведёт её сам, если миграция не доехала.
-- Миграция нужна, чтобы на бою DDL не шёл в запросе пользователя. На бою
-- применяется файлом миграции из supabase/migrations.
--
-- Версия 202609300091, а не …0090: у трёх миграций 30.09 был один номер, а
-- Supabase CLI берёт номер как первичный ключ schema_migrations — db push на
-- дубле падает.

CREATE TABLE IF NOT EXISTS public.request_keys (
  request_key TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT '',
  status INTEGER NOT NULL DEFAULT 0,
  response TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_request_keys_created ON public.request_keys(created_at);
ALTER TABLE public.request_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.request_keys FORCE ROW LEVEL SECURITY;
