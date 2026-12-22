-- Категория жидкости на складе (16.09.2026).
-- По накладным поставщика вместе с маслом едут антифриз, тормозная жидкость и
-- жидкость ГУР: тара та же (канистра, литры, закупка за литр), вязкости нет —
-- в колонке viscosity у них лежит тип («Super Long Life», «DOT 4»). Категория
-- держит подбор масла к машине в рамках масел и подписывает поле правильно.
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'oil';
UPDATE public.products SET category = 'antifreeze' WHERE category = 'oil' AND (name ~* 'antifreeze|антифриз|coolant');
UPDATE public.products SET category = 'brake_fluid' WHERE category = 'oil' AND (name ~* 'brake fluid|dot[ -]?[345]|тормозн' OR viscosity ~* '^dot');
UPDATE public.products SET category = 'psf' WHERE category = 'oil' AND (name ~* 'power steering|\mpsf\M|\mchf\M' OR viscosity IN ('PSF', 'CHF'));
