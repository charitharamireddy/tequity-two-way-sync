# Two-way sync: Salesforce ↔ Tequity portal

Tequity Round 3 exercise. The design is in [`design-document-v2.html`](design-document-v2.html), and the build plan and progress are in [`IMPLEMENTATION-PLAN.md`](IMPLEMENTATION-PLAN.md).

## Run

Requires Node.js 20 or newer (developed on Node 22; see `.nvmrc`). Nothing else needs installing.

```bash
npm install
npm test           # all tests
npm run migrate    # create the schema in ./data/pgdata (PGlite)
```

## Database

- By default the code uses **PGlite**: real PostgreSQL compiled to WebAssembly, installed by `npm install`. That's why everything runs with Node.js alone.
- Set `DATABASE_URL` to use a real PostgreSQL server instead. The SQL is the same.
- To run the database tests against a real server, set `TEST_DATABASE_URL`. **That database is wiped before each test**, so use a throwaway one.

## Decisions that differ from the brief

- **Plain JavaScript instead of TypeScript.** The brief asks for TypeScript on Node.js 20+. This code is plain JavaScript (ES modules) with JSDoc type comments, so it runs on Node with no compile step.
- **Web and worker run in one process in the demo.** The design runs them as two processes. PGlite lets only one process open the database, so the demo hosts both roles in one process. They still communicate only through the `outbox` table.
