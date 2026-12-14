# effect-query-builder

A typed SQL query builder for Effect SQL. It compiles queries to SQL and bind parameters for PostgreSQL, SQLite, and MySQL, decodes results with Effect Schema, and runs as an Effect with `SqlClient`.

## Agent instructions

Copy this block into `AGENTS.md` or another agent guide, or point a coding agent at this section before writing queries.

```markdown
## Using effect-query-builder

- Require `effect` 4.0.7 or newer and an Effect SQL driver layer such as `@effect/sql-pg`, `@effect/sql-sqlite-bun`, or `@effect/sql-mysql2`.
- Define tables with `Table.fromSchema(name, Schema.Struct(...), options)` or `Table.fromModel(name, model, options)`. Reference columns through `table.c.<key>`, not `table.<key>`. Use `Table.withNaming("snake_case")` or pass a `(key: string) => string` function when physical column names differ from schema keys.
- `Table.fromSchema` omits columns marked `{ autoIncrement: true }` or `{ generated: true }` from insert and update inputs. It marks columns with `{ default: "..." }` optional on insert.
- Build reads with `from(table).select({ ... })` or `select({ ... }).from(table)`. Chain `.innerJoin(...)`, `.leftJoin(...)`, `.rightJoin(...)`, `.fullJoin(...)`, `.crossJoin(...)`, `.where(...)`, `.groupBy(...)`, `.having(...)`, `.orderBy(...)`, `.limit(...)`, and `.offset(...)`.
- Yield any SELECT, write, or DDL builder as an Effect that requires `SqlClient`. On a SELECT query, use `.findOne()` for one row, `.findOneOption()` for an optional row, `.findNonEmpty()` for a nonempty array, or `.stream()` to stream rows.
- Nest child queries inside `.select(...)` with `multiset(childQuery, predicate)` for an array of rows or `jsonObject(childQuery, predicate)` for the first row or `null`. Call `.toFragment(dialect)` when interpolating a query with nested projections into an Effect SQL template.
- Build writes with `insertInto(table).values(...)`, `insertInto(table).fromSelect(...)`, `update(table).set(...).where(...)`, and `deleteFrom(table).where(...)`. Import builders from `@pekochan069/effect-query-builder/pg`, `@pekochan069/effect-query-builder/sqlite`, or `@pekochan069/effect-query-builder/mysql` (or `mariadb` from `@pekochan069/effect-query-builder/mysql`) when using `.onConflictDoNothing()`, `.onConflictDoUpdate(...)`, `.onDuplicateKeyUpdate(...)`, or `.returning(...)`.
- Batch concurrent lookups with `findById(table, key)`, `findByGroup(table, key)`, or `query.toResolver(...)`, and call them with `SqlResolver.request(resolver)` from `effect/sql`.
- Write schema migrations with `@pekochan069/effect-query-builder/ddl` using `createTable`, `dropTable`, `createIndex`, `dropIndex`, and `alterTable`.
- Use the exported expression helpers (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `and`, `or`, `not`, `inArray`, `notInArray`, `isNull`, `isNotNull`, `like`, `between`, `asc`, `desc`, `count`, `sum`, `avg`, `min`, `max`, `add`, `subtract`, `multiply`, `divide`), plus `/pg` helpers (`ilike`, `jsonbContains`, `jsonbGet`, `jsonbHasKey`, `jsonbText`) and `/sqlite` helpers (`jsonArrayLength`, `jsonExtract`, `jsonType`). Use `raw(schema, fragment)` only when no helper covers the SQL expression.
- Compile SQL without a database connection using `selectQuery.compile(dialect)` or `yield* writeQuery.compile(dialect)`, where `dialect` is `"pg"`, `"sqlite"`, or `"mysql"`.
```

## Installation

Install `@pekochan069/effect-query-builder`, `effect` (4.0.7 or newer), and the Effect SQL driver for your database.

```bash
npm install @pekochan069/effect-query-builder effect @effect/sql-pg
```

Replace `@effect/sql-pg` with `@effect/sql-sqlite-bun` or `@effect/sql-mysql2` when targeting SQLite or MySQL.

## Define tables

Define a table from an Effect `Schema.Struct` with `Table.fromSchema`, or from an Effect `Model` with `Table.fromModel`. Reference columns through `table.c`.

```ts
import { Table } from "@pekochan069/effect-query-builder";
import { Schema } from "effect";

const users = Table.fromSchema(
  "users",
  Schema.Struct({
    id: Schema.Int,
    email: Schema.String,
    active: Schema.Boolean,
  }),
  {
    primaryKey: "id",
    unique: [["email"]],
    columns: {
      id: { autoIncrement: true },
      email: { sqlType: { mysql: "VARCHAR(255)" } },
    },
  }
);

const posts = Table.fromSchema(
  "posts",
  Schema.Struct({
    id: Schema.Int,
    authorId: Schema.Int,
    title: Schema.String,
  }),
  {
    primaryKey: "id",
    columns: {
      id: { autoIncrement: true },
    },
  }
);
```

## Query rows

Build a SELECT query with `from` and chain clauses. Yield the query inside `Effect.gen` to run it against `SqlClient` and decode each row with its Effect Schema.

```ts
import { desc, eq, from } from "@pekochan069/effect-query-builder";
import { Effect } from "effect";

const activeUsers = from(users)
  .select({ id: users.c.id, email: users.c.email })
  .where(eq(users.c.active, true))
  .orderBy(desc(users.c.id))
  .limit(20);

const program = Effect.gen(function* () {
  const rows = yield* activeUsers;
  const first = yield* activeUsers.findOneOption();
  return { first, rows };
});
```

Use `.findOne()`, `.findOneOption()`, `.findNonEmpty()`, or `.stream()` to change the result shape. Call `.compile("pg" | "sqlite" | "mysql")` to inspect `{ sql, params }` without opening a connection, or `.toFragment(dialect)` to interpolate a query into an Effect SQL template.

Import `$notNull` from the package root to assert that a selected column has a value. For example, `.select({ title: $notNull(posts.c.title) })` excludes `null` from the result type even after a left join. The SQL stays the same. A SQL `NULL`, including one from a missing joined row, fails decoding with a `SchemaError`. Use `.where(isNotNull(posts.c.title))` to filter those rows out.

Set operations use one decoder for all rows. Apply matching `$notNull` assertions to corresponding columns on both sides. `INSERT SELECT` bypasses result decoding, so `$notNull` leaves its SQL nullability checks in place.

On PostgreSQL and MySQL 8.4, use `.forUpdate()` or `.forShare()` inside a transaction. By default the query waits for conflicting locks. Add `.nowait()` to fail immediately or `.skipLocked()` to skip locked rows. For example, `from(posts).orderBy(posts.c.id).limit(1).forUpdate().skipLocked()` selects the first available post. PostgreSQL rejects row locks with `DISTINCT`, `DISTINCT ON`, `GROUP BY`, or `HAVING`.

SQLite `RIGHT JOIN` and `FULL OUTER JOIN` require version 3.39 or later. [SQLite 3.39 release notes](https://sqlite.org/releaselog/3_39_0.html)

## Native SQL types

Use `defineSqlType` and `columns.<key>.nativeType` when a column needs a specific SQL type. The declaration supplies the physical type and its dialect rules, and Effect Schema encodes and decodes the application value. The same declaration works with `Table.fromSchema` and `Table.fromModel`.

For example, create the PostgreSQL composite type `geometry.point_pair` with two integer fields named `x` and `y` in a migration. This declaration writes a composite literal with an explicit SQL cast and reads the value as JSON.

```ts
import {
  bind,
  defineSqlType,
  eq,
  from,
  insertInto,
  Table,
} from "@pekochan069/effect-query-builder";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const Pair = Schema.Struct({ x: Schema.Int, y: Schema.Int });

const program = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const pointPair = defineSqlType({
    pg: {
      name: ["geometry", "point_pair"],
      castTarget: sql`"geometry"."point_pair"`,
      operators: { "=": [] },
      bind: ({ x, y }: typeof Pair.Encoded) => `(${x},${y})`,
      read: (column) => sql`to_jsonb(${column})`,
    },
  });
  const points = Table.fromSchema(
    "points",
    Schema.Struct({ id: Schema.Int, location: Pair }),
    { columns: { location: { nativeType: pointPair } } }
  );

  const location = { x: 7, y: -2 };
  yield* insertInto(points).values({ id: 1, location });

  const parameter = yield* bind(points.c.location, location, "pg");
  return yield* from(points).where(eq(points.c.location, parameter));
});
```

Use the same table definition with `createTable` in your migration after creating the type. The `name` array quotes each identifier separately. Use `modifiers` for types such as `vector(3)`, `array: true` for array columns, and `ddl` when the type needs a custom declaration. Treat `ddl` and `castTarget` as trusted SQL. Add a native declaration or an explicit `sqlType` fallback for every dialect you target.

`operators` declares which infix operators a native type supports. An empty list accepts the same physical type. List additional right-hand types when the database supports that combination, for example `operators: { "=": ["cidr"] }` on PostgreSQL `inet`. Use `cast(input, declaration, schema)` for an explicit SQL cast. Use `sqlOperator(operator, left, right, schema, resultType)` for a declared operator such as pgvector's `<->`. The optional `resultType` preserves the result's physical type through projections.

Writes use the field's Schema encoder and native bind hook. `bind(column, value, dialect)` performs that preparation for a comparison, so SELECT compilation can remain synchronous. The read hook runs on result values in SELECT, `RETURNING`, `jsonObject`, and `multiset`. Intermediate joins and set operations use the physical values. Cast set operands to a common SQL type when their native identities differ. Use an explicit dialect when compiling a fragment that applies a read hook.

MariaDB can reevaluate a computed `RETURNING` expression while checking for `NULL` before applying its read hook.

To use binary transport for a custom PostgreSQL type, query its OID and array OID and register the codec with the driver's client-local registry before opening the query connection. The live examples show a schema-qualified composite, binary scalar and array transport, and pgvector. [Native SQL type integration examples](tests/native-sql-types.integration.test.ts)

## Nested relations

Put `multiset(query, predicate)` or `jsonObject(query, predicate)` inside `.select(...)` to fetch parent and child rows in one SQL statement.

```ts
import {
  desc,
  eq,
  from,
  jsonObject,
  multiset,
} from "@pekochan069/effect-query-builder";

const authorPosts = from(posts)
  .select({ id: posts.c.id, title: posts.c.title })
  .orderBy(desc(posts.c.id));

const matchAuthor = eq(posts.c.authorId, users.c.id);

const authorsWithPosts = from(users).select({
  id: users.c.id,
  latestPost: jsonObject(authorPosts, matchAuthor),
  posts: multiset(authorPosts.limit(3), matchAuthor),
});
```

`multiset` returns an empty array when no child rows match. `jsonObject` returns the first matching child row or `null`, including when the child has `LIMIT 0`. The correlation predicate filters child rows before ordering and pagination. Use distinct table aliases when both queries refer to the same table. Wrap a compound child query with `.as()` and `from()` before correlating it.

Child projections use their Effect Schema decoders at every level. A native SQL timestamp without a time zone decodes as UTC for `Schema.Date`. For binary columns, project a JSON-compatible text value and use a matching codec such as `Schema.Uint8ArrayFromHex`. SQLite rejects raw BLOB values in JSON objects. [SQLite JSON functions](https://www.sqlite.org/json1.html#jobj)

On PostgreSQL, SQLite, and MySQL, the child's `ORDER BY` determines array order and `LIMIT` bounds the rows included in the array. Add a unique tie-breaker to `ORDER BY` for stable ordering among equal sort keys. With no `ORDER BY`, row order is unspecified. Correlated derived tables require MySQL 8.0.14 or newer. For an ordered MySQL `DISTINCT` child, include its sort expressions in the child projection. Reuse the same expression in the projection and in `orderBy` when the sort key is computed. [MySQL derived tables](https://dev.mysql.com/doc/refman/8.0/en/derived-tables.html)

Use `.toFragment(dialect)` to interpolate a query with nested projections into an Effect SQL template.

## Write queries

Use `insertInto`, `update`, and `deleteFrom` for writes. Import them from `@pekochan069/effect-query-builder/pg`, `@pekochan069/effect-query-builder/sqlite`, or `@pekochan069/effect-query-builder/mysql` to enable dialect-specific clauses such as upserts and `RETURNING`.

```ts
import { eq } from "@pekochan069/effect-query-builder";
import {
  deleteFrom,
  insertInto,
  update,
} from "@pekochan069/effect-query-builder/pg";
import { Effect } from "effect";

const writeProgram = Effect.gen(function* () {
  const created = yield* insertInto(users)
    .values({ email: "ada@example.com", active: true })
    .onConflictDoUpdate("email", ({ incoming }) => ({
      active: incoming("active"),
    }))
    .returning();

  yield* update(users)
    .set({ active: false })
    .where(eq(users.c.email, "ada@example.com"));

  yield* deleteFrom(users).where(eq(users.c.active, false));

  return created;
});
```

You can use `$notNull` on a write target column in `WHERE` and `RETURNING`. It leaves the SQL unchanged. If `.returning({ note: $notNull(notes.c.note) })` receives SQL `NULL`, decoding fails with a `SchemaError` after the write runs.

PostgreSQL and SQLite support `.onConflictDoNothing()`, `.onConflictDoUpdate(target, patch)`, and `.returning(...)`. MySQL supports `.onDuplicateKeyUpdate(patch)`, and the `mariadb` export from `@pekochan069/effect-query-builder/mysql` enables `RETURNING` on inserts and deletes for MariaDB 10.5 or newer. Use `.returning()` to decode the full table row or pass a projection to decode selected fields. [MariaDB 10.5 release notes](https://mariadb.com/docs/release-notes/community-server/old-releases/10.5/what-is-mariadb-105)

The upsert callback can combine existing column values with incoming ones.

```ts
import { add, Table } from "@pekochan069/effect-query-builder";
import { insertInto } from "@pekochan069/effect-query-builder/pg";
import { Schema } from "effect";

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

Use `.values(rowOrRows)` for decoded input rows. For `INSERT SELECT`, call `.fromSelect(query)` and give each scalar projection the logical key of its destination column. Destinations with whole-row schema checks require `.values()`.

In SQLite, every row in a bulk insert must supply the same nonempty set of columns. SQLite rejects `DEFAULT VALUES` with `ON CONFLICT`. [SQLite INSERT syntax](https://www.sqlite.org/lang_insert.html)

Yielding `.compile(dialect)` encodes write inputs and returns SQL and bind parameters without a client. When interpolating a scoped or dialect-specific SELECT into an Effect SQL template, use `.toFragment(dialect)` with the client dialect. Running the builder directly as an Effect checks the dialect against `SqlClient`.

## Batched lookups

Create a resolver once with `findById`, `findByGroup`, or `query.toResolver(...)`, then call it concurrently with `SqlResolver.request`. `findById(table, key)` and `findByGroup(table, key)` use the column schema to encode request values and the table schema to decode rows.

```ts
import { findById } from "@pekochan069/effect-query-builder";
import { Effect } from "effect";
import { SqlResolver } from "effect/sql";

const postById = findById(posts, "id");

const loadPosts = Effect.forEach([1, 2, 3], SqlResolver.request(postById), {
  concurrency: "unbounded",
});
```

Use `.toResolver()` to batch a SELECT with its own filters or projection.

```ts
import { from, inArray } from "@pekochan069/effect-query-builder";
import { Schema } from "effect";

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

Effect batches concurrent requests to the same resolver by default. Transaction isolation requires Effect 4.0.7 or newer when the batch query supplies its own SQL client. A resolver keeps requests inside `sql.withTransaction` in a separate batch from requests outside it. Use separate resolver instances for separate databases or tenant contexts.

## Migrations

Import `@pekochan069/effect-query-builder/ddl` to reuse table definitions inside Effect SQL migrations. Each DDL operation uses the active `SqlClient` to select its dialect. Load migration files with `fromFileSystem` from `effect/sql/MigratorFileSystem` or pass the Effects to `Migrator.fromRecord`. Call `.toFragment(dialect)` to interpolate an operation into an Effect SQL template.

```ts
import * as Ddl from "@pekochan069/effect-query-builder/ddl";
import { Effect } from "effect";

export default Effect.gen(function* () {
  yield* Ddl.createTable(users, { ifNotExists: true });
  yield* Ddl.createTable(posts, { ifNotExists: true });
  yield* Ddl.createIndex(posts, {
    name: "posts_author_idx",
    columns: [posts.c.authorId],
  });
});
```

`createTable` uses the table's physical names, SQL types, nullability, defaults, and constraints. Put `autoIncrement: true` on a single-column integer primary key to generate values in the database. For `Table.fromModel`, define the model's write variants with `Model.GeneratedByDb` so inserts and updates omit that field. Column `default` and `sqlType` overrides contain SQL written by the migration author. For example, `sqlType: { mysql: "VARCHAR(255)" }` overrides a column's inferred type on MySQL. Foreign keys accept columns from table definitions and SQL actions such as `onDelete: "CASCADE"` and `onUpdate: "RESTRICT"`.

The `/ddl` entry point also exports `dropTable`, `dropIndex`, and `alterTable`. Pass the same index definition to `dropIndex`. For `alterTable(table).addColumn(column)`, use the definition that includes the new column. To rename or drop a column, pass its reference from the definition before the change. The second argument to `renameColumn` is the new physical name. PostgreSQL and MySQL also support `addConstraint` and `dropConstraint` for primary keys, unique constraints, and foreign keys.

TypeScript checks schema keys and literal column name overrides. When a name comes from the naming function or another runtime value, the builder checks the column reference before sending SQL.

SQLite DDL uses `main` when the table definition omits its schema. Pass an explicit schema for an attached or temporary database. SQLite requires a table rebuild to add or drop table constraints. [SQLite name resolution](https://sqlite.org/lang_naming.html) [SQLite ALTER TABLE](https://sqlite.org/lang_altertable.html)

## Entry points

| Import path | Purpose |
| --- | --- |
| `@pekochan069/effect-query-builder` | Tables, dialect-neutral SELECT and write builders, expressions, nested relations, and resolvers |
| `@pekochan069/effect-query-builder/pg` | PostgreSQL-scoped builders and expressions (`ilike`, `jsonb*`) |
| `@pekochan069/effect-query-builder/sqlite` | SQLite-scoped builders and expressions (`jsonExtract`, `jsonType`, `jsonArrayLength`) |
| `@pekochan069/effect-query-builder/mysql` | MySQL-scoped builders and the `mariadb` write builder |
| `@pekochan069/effect-query-builder/ddl` | Schema DDL helpers (`createTable`, `dropTable`, `createIndex`, `dropIndex`, `alterTable`) |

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
| PostgreSQL | `EQB_TEST_POSTGRES_URL` (`postgres://`) | `pgvector/pgvector:0.8.2-pg17` |
| pgvector | `EQB_TEST_PGVECTOR_URL` (`postgres://`) | Same PostgreSQL service |
| MySQL | `EQB_TEST_MYSQL_URL` (`mysql://`) | `mysql:8.4.13` |
| MariaDB | `EQB_TEST_MARIADB_URL` (`mysql://`) | `mariadb:11.4` |

For a local MySQL 8 test container with its default authentication, use `?allowPublicKeyRetrieval=true` on the loopback URL.

Set `EQB_TEST_PGVECTOR_URL` to a dedicated PostgreSQL test database with the pgvector extension files installed. The vector test creates the extension if needed.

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

- SQL rendering preserves quoted content, doubles delimiters, and emits one placeholder and parameter per bind token in order. This includes the operand and target of a cast between surrounding bind tokens. It rejects empty identifiers and identifiers that contain NUL. The proofs cover string literal forms and the results of empty `AND`, `OR`, `IN`, and `NOT IN`.
- Clause checks cover first-row and offset-only limits, dialect support for `FULL OUTER JOIN` and `RETURNING`, and PostgreSQL restrictions on `FOR UPDATE` with `DISTINCT`, `GROUP BY`, or `HAVING`.
- SELECT checks cover distinct projection aliases, column scope, outer join nullability, and which projection layouts and encodings can appear together in a set operation.
- Write checks cover `INSERT SELECT` projection shape, alias order and nullability, bulk insert column order, distinct target columns, and dialect restrictions. They reject writes that would bypass whole-row validation.
- Table metadata checks cover duplicate column names, omission of generated columns from writes, and uniform inferred storage.
- DDL checks cover defaults, primary key nullability, identity columns, and PostgreSQL serial types. They also cover SQLite schema defaults and name comparison, matching foreign key arity and qualified targets, and dialect restrictions on foreign key actions and `ALTER TABLE`.

After editing the annotated TypeScript, use `lsc regen --backend=dafny --extra-flags=--isolate-assertions src/kernel/invariants.ts` to update the generated Dafny while carrying over the proof.
