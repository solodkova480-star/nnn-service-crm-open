-- Аккаунты приложения: подтверждение связки с карточкой клиента и поколение токенов.
--
-- customer_link_status: до этой миграции регистрация по телефону сразу отдавала
-- аккаунту всю карточку CRM. Посторонний, зная только номер будущего клиента,
-- занимал «пустой» телефон, и машина, которую менеджер позже оформлял на этот
-- номер, оказывалась в его приложении. Теперь карточка отдаётся только когда
-- владение доказано: госномером при регистрации или кодом машины из WhatsApp.
-- Существующие аккаунты помечаются confirmed — они уже работают, ломать их не нужно.
--
-- token_version: смена пароля не отзывала выданные токены (живут 90 дней), и
-- восстановление пароля не выгоняло чужого с устройства. Теперь поколение растёт
-- вместе с паролем, а старые токены перестают действовать.

alter table client_accounts
  add column if not exists customer_link_status text not null default 'confirmed';

alter table client_accounts
  add column if not exists token_version integer not null default 1;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'client_accounts_link_status') then
    alter table client_accounts
      add constraint client_accounts_link_status
      check (customer_link_status in ('confirmed', 'unconfirmed'));
  end if;
end $$;
