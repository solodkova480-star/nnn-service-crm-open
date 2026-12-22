-- Подобранные фильтры хранятся на самой работе.
--
-- Раньше артикулы жили только внутри позиции масла (selection_evidence), а у
-- работы «только фильтры» — клиент со своим маслом, электромобиль — позиций
-- нет вовсе, и механик открывал по QR пустое задание.
ALTER TABLE service_jobs ADD COLUMN IF NOT EXISTS service_filters TEXT NOT NULL DEFAULT '{}';
