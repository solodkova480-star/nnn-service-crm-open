-- Прямая цена литра из канистры на масле: во вкладке «Цены» владелец задаёт
-- её отдельно от цены на посту (бочки). Пусто — наценка на канистры.
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS canister_sale_price_per_liter_tiyn INTEGER;
