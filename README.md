# effect-query-builder

A query builder for Effect SQL. The compiler kernel emits SQL and bind values for PostgreSQL, SQLite, and MySQL without opening a connection.

## Nested relations

Put `multiset(query)` or `jsonObject(query)` in a SELECT projection to fetch parent and child rows in one SQL statement. Pass a second predicate to correlate the child with the current parent. The predicate is applied before the child is ordered and paginated. Use distinct table aliases when both queries refer to the same table. Wrap a compound child query with `.as()` and `from()` before correlating it.

```ts
import { Schema } from "effect";
import {
  desc,
  eq,
  from,
  jsonObject,
  multiset,
  Table,
} from "effect-query-builder";

const authors = Table.fromSchema("authors", Schema.Struct({ id: Schema.Int }));
const posts = Table.fromSchema(
  "posts",
  Schema.Struct({ authorId: Schema.Int, id: Schema.Int, title: Schema.String })
);

const authorPosts = from(posts)
  .select({ id: posts.c.id, title: posts.c.title })
  .orderBy(desc(posts.c.id));
const matchAuthor = eq(posts.c.authorId, authors.c.id);

const query = from(authors).select({
  id: authors.c.id,
  latest: jsonObject(authorPosts, matchAuthor),
  posts: multiset(authorPosts.limit(3), matchAuthor),
});
```

`multiset` returns an empty array when the child query has no rows. `jsonObject` returns the first child row or `null`, including when the child has `LIMIT 0`. Child projections use their existing Effect Schema decoders at every level. A native SQL timestamp without a time zone decodes as UTC for `Schema.Date`. For binary columns, project a JSON-compatible text value and use a matching codec such as `Schema.Uint8ArrayFromHex`. SQLite rejects raw BLOB values in JSON objects. [SQLite JSON functions](https://www.sqlite.org/json1.html#jobj)

On PostgreSQL, SQLite, and MySQL, the child's `ORDER BY` determines array order and `LIMIT` bounds the rows included in the array. Add a unique tie-breaker to `ORDER BY` when you need stable ordering among equal sort keys. With no `ORDER BY`, row order is unspecified. Correlated derived tables require MySQL 8.0.14 or newer. For an ordered MySQL `DISTINCT` child, include its sort expressions in the child projection. Reuse the same expression in the projection and in `orderBy` when the sort key is computed. [MySQL derived tables](https://dev.mysql.com/doc/refman/8.0/en/derived-tables.html)

Use `.toFragment(dialect)` to interpolate a query that contains a nested projection into an Effect SQL template.

## Batched lookups

Create a resolver once and reuse it for concurrent lookups. `findById(table, key)` and `findByGroup(table, key)` use the column schema to encode request values and the table schema to decode rows.

```ts
import { Effect } from "effect";
import { findById } from "effect-query-builder";
import { SqlResolver } from "effect/sql";

// Reuse the posts table from the nested relations example.
const postsById = findById(posts, "id");
const loadPosts = Effect.forEach([3, 1, 2], SqlResolver.request(postsById), {
  concurrency: "unbounded",
});
```

Use `.toResolver()` to batch a SELECT with its own filters or projection.

```ts
import { Schema } from "effect";
import { from, inArray } from "effect-query-builder";

const titlesById = from(posts)
  .select({ id: posts.c.id, title: posts.c.title })
  .toResolver({
    mode: "findById",
    request: Schema.Int,
    batch: (base, ids) => base.where(inArray(posts.c.id, ids)),
    resultId: (row) => row.id,
  });
```

The batch callback receives schema-encoded request values. The `findById` mode matches rows by `resultId`. The `grouped` mode uses `requestGroupKey` and `resultGroupKey` to match each request to one or more rows. Both modes fail a missing lookup with `NoSuchElementError`. The `ordered` mode expects one row per request in the same order as the encoded requests.

Effect batches concurrent requests to the same resolver by default. The library requires Effect 4.0.7 or newer for transaction isolation when the batch query supplies its own SQL client. A resolver keeps requests inside `sql.withTransaction` in a separate batch from requests outside it. Use separate resolver instances for separate databases or tenant contexts.

## Write queries

Build writes with `insertInto(table).values(rowOrRows)`, `update(table).set(patch)`, and `deleteFrom(table)`. Use `.where(predicate)` on updates and deletes. Writes are Effects that use `SqlClient`. Running `.compile(dialect)` as an Effect encodes the inputs and returns SQL and binds without a client.

```ts
import { Schema } from "effect";
import { add, Table } from "effect-query-builder";
import { insertInto } from "effect-query-builder/pg";

const counters = Table.fromSchema(
  "counters",
  Schema.Struct({ id: Schema.Int, hits: Schema.Int }),
  { primaryKey: "id" }
);

const upsert = insertInto(counters)
  .values({ id: 1, hits: 3 })
  .onConflictDoUpdate("id", ({ target, incoming }) => ({
    hits: add(target.c.hits, incoming("hits")),
  }))
  .returning({ hits: counters.c.hits });
```

For `INSERT … SELECT`, call `.fromSelect(query)` and give each scalar projection the logical key of its destination column. Use `.values()` with decoded rows for destinations with whole-row schema checks.

In SQLite, every row in a bulk batch must supply the same nonempty set of columns. SQLite rejects `DEFAULT VALUES` with `ON CONFLICT`. [SQLite `INSERT` syntax](https://www.sqlite.org/lang_insert.html)

The `/pg`, `/sqlite`, and `/mysql` entry points scope builders to those dialects. PostgreSQL and SQLite support `.onConflictDoNothing()` and `.onConflictDoUpdate(target, patch)`. MySQL supports `.onDuplicateKeyUpdate(patch)`. Use `.returning()` to decode the full table row or pass a projection to decode selected fields. The `mariadb` export from `/mysql` enables `INSERT … RETURNING` and `DELETE … RETURNING` on MariaDB 10.5 or later. [MariaDB 10.5 release notes](https://mariadb.com/docs/release-notes/community-server/old-releases/10.5/what-is-mariadb-105)

When interpolating a scoped or dialect-specific SELECT into an Effect SQL template, use `.toFragment(dialect)` with the dialect of the client that will run the statement. Running the builder directly as an Effect checks the dialect against `SqlClient`.

## Migrations

Import `effect-query-builder/ddl` to use table definitions in an Effect SQL migration. Each DDL operation is an Effect that uses the active `SqlClient` to select its dialect. Load migration files with `fromFileSystem` from `effect/sql/MigratorFileSystem`, or pass the Effects to `Migrator.fromRecord`. Call `.toFragment(dialect)` to interpolate an operation into an Effect SQL template.

```ts
import { Effect, Schema } from "effect";
import { Table } from "effect-query-builder";
import * as Ddl from "effect-query-builder/ddl";

const users = Table.fromSchema(
  "users",
  Schema.Struct({ id: Schema.Int, email: Schema.String }),
  {
    primaryKey: "id",
    columns: {
      id: { autoIncrement: true },
      email: { sqlType: { mysql: "VARCHAR(255)" } },
    },
  }
);

export default Effect.gen(function* () {
  yield* Ddl.createTable(users, { ifNotExists: true });
  yield* Ddl.createIndex(users, {
    name: "users_email_idx",
    columns: [users.c.email],
    unique: true,
  });
});
```

`createTable` uses the table's physical names, SQL types, nullability, defaults, and constraints. Put `autoIncrement: true` on a single-column integer primary key to generate values in the database. For `Table.fromModel`, define the model's write variants with `Model.GeneratedByDb` so inserts and updates omit that field. Column `default` and `sqlType` overrides are SQL written by the migration author. Foreign keys accept columns from table definitions and SQL actions such as `onDelete: "CASCADE"` and `onUpdate: "RESTRICT"`.

Pass the same index definition to `dropIndex`. For `alterTable(table).addColumn(column)`, use the table definition that includes the new column. To rename or drop a column, pass its reference from the definition before the change. The second argument to `renameColumn` is the new physical name. PostgreSQL and MySQL also support `addConstraint` and `dropConstraint` for primary keys, unique constraints, and foreign keys.

TypeScript checks schema keys and literal column name overrides. When a name comes from the naming function or another runtime value, the builder checks the column reference before sending SQL.

SQLite DDL uses `main` when the table definition omits its schema. Pass an explicit schema for an attached or temporary database. SQLite requires a table rebuild to add or drop table constraints. [SQLite name resolution](https://sqlite.org/lang_naming.html) [SQLite `ALTER TABLE`](https://sqlite.org/lang_altertable.html)

## Development

```bash
bun install
bun run test
bun run check-types
bun run bench:types
bun run check
```

`bun run test` includes the in-memory SQLite integration suite and the MySQL and MariaDB compiled SQL snapshots. The live suites use the Effect SQL drivers. When running locally, set the URLs for any dedicated test databases you have available. CI starts all three services with Docker.

| Test database | Environment variable | CI image |
| --- | --- | --- |
| PostgreSQL | `EQB_TEST_POSTGRES_URL` (`postgres://`) | `postgres:17-alpine` |
| MySQL | `EQB_TEST_MYSQL_URL` (`mysql://`) | `mysql:8.4.13` |
| MariaDB | `EQB_TEST_MARIADB_URL` (`mysql://`) | `mariadb:11.4` |

For a local MySQL 8 test container with its default authentication, use `?allowPublicKeyRetrieval=true` on the loopback URL.

`bun run check-types` checks the source and verifies type regressions against the built package declarations.

`bun run bench:types` compiles a separate 100-table workload with joins, CTEs, and three levels of `multiset`. It reports wall time for `tsrs --noEmit --fast` and for `tsc` when installed. Compare timings on the same machine and toolchain. CI fails on compiler errors, including `TS2589`, and records timing in the job log.

The initial baseline used five runs with Bun 1.4.4 on Linux x64 and an AMD Ryzen 5 7600. `tsrs` 7.1.0-beta.tsrs5 had a median wall time of 110 ms (105 to 129 ms). `tsc` 7.0.2 had a median of 307 ms (252 to 352 ms).

## Verify the SQL compiler

Install Node.js and [Dafny 4.11.0](https://github.com/dafny-lang/dafny/releases/tag/v4.11.0), then run these commands from the repository root.

```bash
npm install --global lemmascript@0.6.14
bun run check-proofs
```

The script runs `lsc check --backend=dafny`. Dafny checks the annotated functions in the TypeScript files listed in `LemmaScript-files.txt`.

- SQL rendering preserves quoted content, doubles delimiters, and emits one placeholder and parameter per bind token in order. It rejects empty identifiers and identifiers that contain NUL. The proofs cover string literal forms and the results of empty `AND`, `OR`, `IN`, and `NOT IN`.
- Clause checks cover first-row and offset-only limits, dialect support for `FULL OUTER JOIN` and `RETURNING`, and PostgreSQL restrictions on `FOR UPDATE` with `DISTINCT`, `GROUP BY`, or `HAVING`.
- SELECT checks cover distinct projection aliases, column scope, outer join nullability, and which projection layouts and encodings can appear together in a set operation.
- Write checks cover `INSERT SELECT` projection shape, alias order and nullability, bulk insert column order, distinct target columns, and dialect restrictions. They reject writes that would bypass whole-row validation.
- Table metadata checks cover duplicate column names, omission of generated columns from writes, and uniform inferred storage.
- DDL checks cover defaults, primary key nullability, identity columns, and PostgreSQL serial types. They also cover SQLite schema defaults and name comparison, matching foreign key arity and qualified targets, and dialect restrictions on foreign key actions and `ALTER TABLE`.

SQLite `RIGHT JOIN` and `FULL OUTER JOIN` require version 3.39 or later. [SQLite 3.39 release notes](https://sqlite.org/releaselog/3_39_0.html)

After editing the annotated TypeScript, use `lsc regen --backend=dafny --extra-flags=--isolate-assertions packages/effect-query-builder/src/kernel/invariants.ts` to update the generated Dafny while carrying over the proof.
