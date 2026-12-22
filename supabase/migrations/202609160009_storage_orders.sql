-- Заказ-наряд со склада (16.09.2026).
-- Менеджер продаёт с одной кассы масло литрами, антифриз канистрами и фильтры
-- штуками одному покупателю одной оплатой. Строки масла и жидкостей остаются в
-- oil_sales, детали — в storage_part_sales; все под одним кодом заказа.
ALTER TABLE public.oil_sales ADD COLUMN IF NOT EXISTS order_code TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS public.storage_part_sales (
  id BIGSERIAL PRIMARY KEY,
  order_code TEXT NOT NULL DEFAULT '',
  item_id BIGINT NOT NULL REFERENCES public.warehouse_items(id),
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  quantity NUMERIC(12,3) NOT NULL CHECK (quantity > 0),
  unit_price_tiyn BIGINT NOT NULL CHECK (unit_price_tiyn >= 0),
  cost_tiyn BIGINT NOT NULL DEFAULT 0,
  amount_tiyn BIGINT NOT NULL CHECK (amount_tiyn >= 0),
  buyer_kind TEXT NOT NULL CHECK (buyer_kind IN ('walk_in', 'workshop', 'client')),
  workshop_id BIGINT REFERENCES public.wholesale_buyers(id),
  customer_id BIGINT REFERENCES public.customers(id),
  payment_method TEXT NOT NULL DEFAULT 'cash',
  paid INTEGER NOT NULL DEFAULT 1,
  note TEXT NOT NULL DEFAULT '',
  sold_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  returned_at TIMESTAMPTZ,
  return_reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_storage_part_sales_created ON public.storage_part_sales(created_at);
CREATE INDEX IF NOT EXISTS idx_oil_sales_order_code ON public.oil_sales(order_code);
ALTER TABLE public.storage_part_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.storage_part_sales FORCE ROW LEVEL SECURITY;
