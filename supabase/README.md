# Supabase schema

The migrations in `migrations/` are ordered, transactional, and safe to apply
more than once. They create the operational schema first, load the stable
staff/product reference rows, and mirror the 231 verified Toyota owner-manual
oil specifications used by the local fallback. No demo customer, vehicle,
barrel, payment, order, or service history is inserted.

## Apply

Use the Supabase CLI with the project database password (the anon/service-role
API keys cannot execute DDL migrations):

```powershell
npx supabase login
npx supabase link --project-ref your-project
npx supabase db push
```

Alternatively, execute all files in filename order in the Supabase SQL Editor.

## Runtime connection and access model

The Next.js server connects directly to PostgreSQL through the Supabase
Transaction Pooler URI in `SUPABASE_DB_URL` (port 6543). The connection string
must stay server-only and must never use a `NEXT_PUBLIC_*` name. API keys are not
used by the database layer.

All 25 application tables have RLS enabled and forced. `anon` and
`authenticated` receive no table permissions or policies. The standard Supabase
`postgres` database role used by the pooler owns the tables and can run the
server-side transactions; browser clients cannot query the tables directly.
If a least-privilege application role is introduced later, grant only the
required table/sequence/function rights and give that role `BYPASSRLS` or add
explicit server policies before switching the connection string.

The database normalizes every VIN/FRAME into `vehicles.identifier_key` with a
trigger and every barrel code into the generated `containers.code_key`, making
both comparisons concurrency-safe and unique at database level.
