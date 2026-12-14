import { Database } from "bun:sqlite";
import { expect, expectTypeOf, test } from "bun:test";

import { Effect, Schema } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, SqlError, Statement } from "effect/sql";

import { alias, desc, eq, from, Table } from "../src/index.ts";
import * as mysql from "../src/mysql.ts";
import * as pg from "../src/pg.ts";
import * as sqlite from "../src/sqlite.ts";

const documents = Table.fromSchema(
  "documents",
  Schema.Struct({ id: Schema.Int, name: Schema.String, payload: Schema.String })
);

test("compiles PostgreSQL DISTINCT ON, ILIKE, and JSONB operators with ordered binds", () => {
  const query = pg
    .from(documents)
    .select({
      text: pg.jsonbText(documents.c.payload, "label"),
      value: pg.jsonbGet(documents.c.payload, "items", Schema.Json),
    })
    .distinctOn(documents.c.id)
    .where(pg.ilike(documents.c.name, "doc%"))
    .where(pg.jsonbContains(documents.c.payload, { enabled: true }))
    .where(pg.jsonbHasKey(documents.c.payload, "label"))
    .orderBy(documents.c.id);

  expect(query.compile("pg")).toEqual({
    params: ["label", "items", "doc%", '{"enabled":true}', "label"],
    sql: 'SELECT DISTINCT ON ("documents"."id") ("documents"."payload" ->> $1) AS "__eqb_0", ("documents"."payload" -> $2) AS "__eqb_1" FROM "documents" WHERE ((("documents"."name" ILIKE $3) AND ("documents"."payload" @> $4)) AND ("documents"."payload" ? $5)) ORDER BY "documents"."id" ASC',
  });
});

test("executes SQLite JSON expressions with bound paths", () => {
  using database = new Database(":memory:");
  database.run("CREATE TABLE documents (id INTEGER, name TEXT, payload TEXT)");
  database.run("INSERT INTO documents VALUES (?, ?, ?)", [
    1,
    "a",
    '{"items":[1,2],"label":"example"}',
  ]);

  const query = sqlite.from(documents).select({
    kind: sqlite.jsonType(documents.c.payload, "$.label"),
    label: sqlite.jsonExtract(documents.c.payload, "$.label", Schema.String),
    length: sqlite.jsonArrayLength(documents.c.payload, "$.items"),
  });

  const { params, sql } = query.compile("sqlite");
  const binds = Schema.decodeUnknownSync(Schema.Array(Schema.String))(params);

  expect([sql, binds]).toEqual([
    'SELECT json_type("documents"."payload", ?) AS "__eqb_0", json_extract("documents"."payload", ?) AS "__eqb_1", json_array_length("documents"."payload", ?) AS "__eqb_2" FROM "documents"',
    ["$.label", "$.label", "$.items"],
  ]);

  expect(database.query(sql).all(...binds)).toEqual([
    { __eqb_0: "text", __eqb_1: "example", __eqb_2: 2 },
  ]);
});

test("locks SELECT rows after ORDER BY and LIMIT in PostgreSQL and MySQL", () => {
  const query = from(documents)
    .where(eq(documents.c.id, 1))
    .orderBy(desc(documents.c.name))
    .limit(1)
    .forUpdate();

  expectTypeOf<Parameters<typeof query.compile>[0]>().toEqualTypeOf<
    "pg" | "mysql"
  >();
  expect(query.compile("pg").sql).toEndWith(
    'ORDER BY "documents"."name" DESC LIMIT 1 FOR UPDATE'
  );
  expect(mysql.from(documents).forUpdate().compile("mysql").sql).toEndWith(
    "FROM `documents` FOR UPDATE"
  );
});

test("rejects PostgreSQL FOR UPDATE with DISTINCT, GROUP BY, or HAVING", () => {
  const base = pg.from(documents).select({ id: documents.c.id });

  const queries = [
    base.distinct().forUpdate(),
    base.distinctOn(documents.c.id).forUpdate(),
    base.groupBy(documents.c.id).forUpdate(),
    base.having(eq(documents.c.id, 1)).forUpdate(),
  ];

  for (const query of queries) {
    expect(() => query.compile("pg")).toThrow(
      "PostgreSQL FOR UPDATE requires a SELECT without DISTINCT, GROUP BY, or HAVING"
    );
  }
});

test("rejects a PostgreSQL query on a SQLite client before acquiring a connection", () => {
  const client = Effect.runSync(
    SqlClient.make({
      acquirer: Effect.fail(
        new SqlError.SqlError({
          reason: new SqlError.UnknownError({
            cause: "unexpected acquisition",
            message: "unexpected acquisition",
          }),
        })
      ),
      compiler: Statement.makeCompilerSqlite(),
      driver: "sqlite-test",
      spanAttributes: [],
    }).pipe(Effect.provide(Reactivity.layer))
  );

  const queries = [
    pg.from(documents),
    from(documents).where(pg.ilike(documents.c.name, "d%")),
    from(documents).distinctOn(documents.c.id),
    from(documents).forUpdate(),
    from(documents).forShare(),
  ];

  const messages = queries.map(
    (query) =>
      Effect.runSync(
        Effect.flip(Effect.provideService(query, SqlClient.SqlClient, client))
      ).message
  );

  expect(messages).toEqual([
    "SELECT scoped to pg is unsupported by the sqlite dialect profile",
    "ILIKE is unsupported by the sqlite dialect profile",
    "DISTINCT ON is unsupported by the sqlite dialect profile",
    "FOR UPDATE is unsupported by the sqlite dialect profile",
    "FOR SHARE is unsupported by the sqlite dialect profile",
  ]);
});

test("requires an explicit dialect when interpolating a dialect-specific SELECT", () => {
  const sql = Statement.make(
    Effect.die("Offline constructor"),
    Statement.makeCompilerSqlite(),
    [],
    undefined
  );

  const queries = [
    mysql.from(documents),
    from(documents).where(pg.ilike(documents.c.name, "d%")),
    from(documents).fullJoin(
      alias(documents, "other"),
      ({ documents: left, other }) => eq(left.c.id, other.c.id)
    ),
  ];

  for (const query of queries) {
    expect(() => sql`SELECT * FROM (${query})`).toThrow(
      "Use toFragment(dialect)"
    );
  }

  const sqliteQuery = sqlite.from(documents).select({ id: documents.c.id });

  expect(
    sql`SELECT * FROM (${sqliteQuery.toFragment("sqlite")})`.compile()
  ).toEqual([
    'SELECT * FROM (SELECT "documents"."id" AS "__eqb_0" FROM "documents")',
    [],
  ]);
});

test("renders FOR SHARE after pagination on PostgreSQL and MySQL", () => {
  const query = from(documents).forShare().limit(3).offset(1);

  for (const dialect of ["pg", "mysql"] as const) {
    expect(query.compile(dialect).sql).toEndWith("LIMIT 3 OFFSET 1 FOR SHARE");
  }
});

test("rejects FOR SHARE on grouped or distinct PostgreSQL queries", () => {
  const locked = from(documents).forShare();

  for (const query of [
    locked.distinct(),
    locked.distinctOn(documents.c.id),
    locked.groupBy(documents.c.id),
    locked.having(eq(documents.c.id, 1)),
  ]) {
    expect(() => query.compile("pg")).toThrow(
      "PostgreSQL FOR SHARE requires a SELECT without DISTINCT, GROUP BY, or HAVING"
    );
  }
});

test("appends one wait policy to either lock without changing the original query", () => {
  const base = from(documents);
  const update = base.forUpdate();
  const share = base.forShare();

  for (const dialect of ["pg", "mysql"] as const) {
    expect(update.nowait().compile(dialect).sql).toEndWith(
      " FOR UPDATE NOWAIT"
    );
    expect(update.skipLocked().compile(dialect).sql).toEndWith(
      " FOR UPDATE SKIP LOCKED"
    );
    expect(share.nowait().compile(dialect).sql).toEndWith(" FOR SHARE NOWAIT");
    expect(share.limit(1).skipLocked().compile(dialect).sql).toEndWith(
      " LIMIT 1 FOR SHARE SKIP LOCKED"
    );
    expect(share.compile(dialect).sql).toEndWith(" FOR SHARE");
  }
});

type LockMethod = "forShare" | "forUpdate" | "nowait" | "skipLocked";

const callLock = (
  query: Record<LockMethod, (...args: never[]) => void>,
  method: LockMethod
) => {
  query[method]();
};

test("rejects wait policies without a lock and repeated modes or policies", () => {
  const base = from(documents);

  for (const wait of ["nowait", "skipLocked"] as const) {
    expect(() => {
      callLock(base, wait);
    }).toThrow("requires a row lock");

    for (const query of [
      base.forUpdate().skipLocked(),
      base.forShare().nowait(),
    ]) {
      expect(() => {
        callLock(query, wait);
      }).toThrow("already has a wait policy");
    }
  }

  for (const mode of ["forUpdate", "forShare"] as const) {
    for (const query of [
      base.forUpdate(),
      base.forShare(),
      base.forShare().skipLocked(),
    ]) {
      expect(() => {
        callLock(query, mode);
      }).toThrow("already has a row lock");
    }
  }
});
