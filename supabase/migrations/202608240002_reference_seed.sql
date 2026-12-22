-- Stable reference/bootstrap rows used by the existing NNN SERVICE code.
-- Deliberately contains no customers, vehicles, containers, payments, jobs,
-- receipts, mileage, earnings, reminders, or other demo/operational records.

begin;

insert into public.employees (id, name, role, active) values
  (1, 'Тимур', 'mechanic', 1),
  (2, 'Владелец', 'owner', 1),
  (3, 'Арман', 'mechanic', 1)
on conflict (id) do update set
  name = excluded.name,
  role = excluded.role;

insert into public.managers (id, name, active) values
  (1, 'Менеджер точки', 1)
on conflict (id) do update set
  name = excluded.name;

insert into public.products (id, name, viscosity, approvals, price_per_liter_tiyn) values
  (1, 'Mobil 1 ESP', '5W-30', 'API SP · ACEA C3', 450000),
  (2, 'United Oil GOLD 5W-30 C3 / DEXOS 2', '5W-30', 'API SP · ILSAC GF-6 · ACEA C3 · DEXOS 2', 370000),
  (3, 'United Oil GX PLUS 5W-30', '5W-30', 'API SP · ILSAC GF-6 · FORD WSS-M2C961-A1', 304500),
  (4, 'United Oil DURASYN DX-1 0W-20', '0W-20', 'API SP · ILSAC GF-6 · DEXOS 1 Gen 2/3 · TOYOTA · NISSAN', 410000),
  (5, 'United Oil GL-4 Unigear 75W-90', '75W-90', 'API GL-4', 360000),
  (6, 'United Oil ATF DIII Mercon', 'ATF', 'DEXRON III · DEXRON II · MERCON', 300000),
  (7, 'United Oil ATF Multi 4/5/6 Speed', 'ATF', 'Toyota T-IV · Nissan Matic D/J/K/W · Honda Z1 · Mitsubishi SP-III', 335000),
  (8, 'United Oil ATF WS', 'ATF', 'Toyota ATF WS · Lexus ATF WS', 420000)
on conflict (id) do update set
  name = excluded.name,
  viscosity = excluded.viscosity,
  approvals = excluded.approvals,
  price_per_liter_tiyn = excluded.price_per_liter_tiyn;

select setval(pg_get_serial_sequence('public.employees', 'id'), (select max(id) from public.employees), true);
select setval(pg_get_serial_sequence('public.managers', 'id'), (select max(id) from public.managers), true);
select setval(pg_get_serial_sequence('public.products', 'id'), (select max(id) from public.products), true);

commit;
