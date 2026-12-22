-- Лимиты запросов на уровне роли, а не строки подключения.
--
-- Приложение передавало statement_timeout, lock_timeout и
-- idle_in_transaction_session_timeout параметрами сессии при подключении.
-- Через Transaction Pooler (порт 6543) они не действуют: одно серверное
-- соединение обслуживает много клиентов, и параметры конкретного клиента к
-- нему не применяются. На бою это выглядело так: запрос стоял в очереди за
-- блокировкой 35 секунд при «лимите» в три.
--
-- Настройка роли применяется к каждому серверному соединению независимо от
-- того, кто и как к нему подключился. Выполнить один раз в SQL Editor Supabase.

-- Роль берётся текущая: в Supabase это postgres, на своём сервере — та, что
-- задана в docker-compose. Жёстко вписанное имя уронило бы первый запуск
-- базы на сервере, где такой роли нет.
do $$
begin
  execute format('alter role %I set statement_timeout = %L', current_user, '15s');
  execute format('alter role %I set lock_timeout = %L', current_user, '3s');
  execute format('alter role %I set idle_in_transaction_session_timeout = %L', current_user, '15s');
end $$;

-- Уже открытые серверные соединения пулера новые настройки не подхватят:
-- они вступят в силу для соединений, открытых после этой команды. Чтобы не
-- ждать, можно снять сессии приложения — пулер откроет новые сам.
-- select pg_terminate_backend(pid) from pg_stat_activity
--  where application_name = 'nnn-service-crm' and pid <> pg_backend_pid();
