-- Возврат продажи со склада: покупатель принёс канистру назад. Масло — обратно
-- в тару движением прихода, продажа остаётся в журнале дня строкой «возврат».
ALTER TABLE public.oil_sales ADD COLUMN IF NOT EXISTS returned_at TIMESTAMPTZ;
ALTER TABLE public.oil_sales ADD COLUMN IF NOT EXISTS return_reason TEXT NOT NULL DEFAULT '';
