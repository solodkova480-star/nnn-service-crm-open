import assert from "node:assert/strict";
import test from "node:test";

import { PG_COLUMNS } from "../src/lib/database.ts";

/**
 * Подзапрос, которым проект подменяет information_schema.columns: на боевой
 * базе Supabase каталожные таблицы отвечают за миллисекунды, а общее
 * представление обходит все схемы расширений и подвешивает запрос.
 *
 * Раз он выдаёт себя за information_schema.columns, то и колонки обязан
 * повторять. Признак обязательности однажды забыли — и приёмка на бою
 * перестала создавать заказы с «column "is_nullable" does not exist»:
 * проверка «снято ли NOT NULL с mechanic_id» спрашивала именно его.
 */

test("подзапрос PG_COLUMNS отдаёт всё, что у него спрашивают", () => {
  for (const column of ["table_schema", "table_name", "column_name", "is_nullable"]) {
    assert.match(PG_COLUMNS, new RegExp(`AS ${column}\\b`),
      `PG_COLUMNS должен отдавать ${column} — по нему фильтруют вызывающие`);
  }
});

test("обязательность колонки переведена в язык information_schema", () => {
  // В pg_attribute поле называется attnotnull и означает обратное:
  // attnotnull = true это NOT NULL, то есть is_nullable = 'NO'.
  assert.match(PG_COLUMNS, /CASE WHEN a\.attnotnull THEN 'NO' ELSE 'YES' END/);
});
