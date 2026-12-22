-- Учётные записи механиков: владелец заводит человека сам.
--
-- Раньше механики жили в переменных окружения (MECHANIC_ACCOUNTS_JSON): чтобы
-- принять на работу человека, нужно было править настройки Vercel и
-- передеплоить приложение. Теперь владелец заводит механика в своей панели —
-- фамилия, телефон, логин и пароль, — и только после этого механик может войти
-- и получить работу. Старые коды из окружения продолжают действовать, пока
-- владелец не перевёл людей на логины.

alter table employees add column if not exists phone text not null default '';
alter table employees add column if not exists login text;
alter table employees add column if not exists password_hash text;
alter table employees add column if not exists created_at timestamptz;
alter table employees add column if not exists last_login_at timestamptz;

-- Логин уникален среди тех, кому он задан; у старых записей он пустой.
create unique index if not exists idx_employees_login on employees(login) where login is not null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'employees_login_shape') then
    alter table employees
      add constraint employees_login_shape
      check (login is null or login ~ '^[a-z0-9._-]{3,32}$');
  end if;
end $$;
