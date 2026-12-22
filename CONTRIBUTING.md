# Contributing

Bug reports and pull requests are welcome, in English or Russian.

1. Install dependencies with `npm install` and copy `.env.example` to `.env.local`.
2. Keep each pull request focused on one change and add a test for new behaviour.
3. Before opening a pull request, run `npm test`, `npm run lint` and `npm run build`. Tests expect `TZ=Asia/Almaty`.

Never include real customer data, licence plates, documents, supplier prices, database dumps or keys. Use invented examples in tests.
