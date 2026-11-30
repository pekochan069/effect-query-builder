import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  Deferred,
  Effect,
  Result,
  Schema,
  SchemaTransformation,
  Stream,
} from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, SqlError, SqlResolver, Statement } from "effect/sql";
import type { SqlConnection } from "effect/sql";

import {
  asc,
  desc,
  findByGroup,
  findById,
  from,
  inArray,
  Table,
} from "../src/index.ts";

const decodeBinds = Schema.decodeUnknownSync(
  Schema.mutable(
    Schema.Array(Schema.Union([Schema.Number, Schema.String, Schema.Null]))
  )
);

const connection = (db: Database, onQuery: (sql: string) => void) => {
  const execute: SqlConnection.Connection["execute"] = (
    sql,
    params,
    transform
  ) =>
    Effect.try({
      catch: (cause) =>
        new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause }) }),
      try: () => {
        onQuery(sql);
        const binds = decodeBinds(params);

        const rows = db
          .query<SqlConnection.Row, typeof binds>(sql)
          .all(...binds);

        return transform === undefined ? rows : transform(rows);
      },
    });

  const executeRaw: SqlConnection.Connection["executeRaw"] = (sql, params) =>
    execute(sql, params, undefined);

  const executeValues: SqlConnection.Connection["executeValues"] = (
    sql,
    params
  ) =>
    Effect.map(
      execute(sql, params, undefined),
      (rows: readonly SqlConnection.Row[]) =>
        rows.map((row) => Object.values(row))
    );

  return {
    execute,
    executeRaw,
    executeStream: (sql, params, transform) =>
      Stream.unwrap(
        Effect.map(execute(sql, params, transform), Stream.fromIterable)
      ),
    executeUnprepared: execute,
    executeValues,
    executeValuesUnprepared: executeValues,
  } satisfies SqlConnection.Connection;
};

const makeClient = (outside: SqlConnection.Connection, tx = outside) =>
  Effect.runSync(
    SqlClient.make({
      acquirer: Effect.succeed(outside),
      compiler: Statement.makeCompilerSqlite(),
      driver: "sqlite-bun",
      spanAttributes: [],
      transactionAcquirer: Effect.succeed(tx),
    }).pipe(Effect.provide(Reactivity.layer))
  );

const people = Table.fromSchema(
  "people",
  Schema.Struct({
    id: Schema.String.check(Schema.isPattern(/^id:[1-9]\d*$/u)).pipe(
      Schema.decodeTo(
        Schema.Int,
        SchemaTransformation.transform({
          decode: (value) => Number(value.slice(3)),
          encode: (id) => `id:${id}`,
        })
      )
    ),
    group: Schema.NullOr(Schema.Int),
    name: Schema.String,
  })
);

const setup = (db: Database) => {
  db.run(
    'CREATE TABLE people (id TEXT PRIMARY KEY, "group" INTEGER, name TEXT)'
  );
  db.run(
    `INSERT INTO people VALUES ('id:1', 10, 'Ada'), ('id:2', 10, 'Grace'), ('id:3', 20, 'Linus'), ('id:4', NULL, 'Margaret')`
  );
};

test("findById query resolvers encode inputs and load concurrent requests in one SELECT", async () => {
  using db = new Database(":memory:");
  setup(db);
  const statements: string[] = [];

  const sql = makeClient(
    connection(db, (text) => {
      statements.push(text);
    })
  );

  const resolver = from(people)
    .select({ id: people.c.id, name: people.c.name })
    .toResolver({
      mode: "findById",
      request: people.c.id.schema,
      batch: (query, ids) => query.where(inArray(people.c.id, ids)),
      resultId: (row) => row.id,
    });

  const results = await Effect.runPromise(
    Effect.forEach([2, 1, 3, 2], SqlResolver.request(resolver), {
      concurrency: "unbounded",
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
  );

  expect(results).toEqual([
    { id: 2, name: "Grace" },
    { id: 1, name: "Ada" },
    { id: 3, name: "Linus" },
    { id: 2, name: "Grace" },
  ]);
  expect(statements).toHaveLength(1);
});

test("a grouped table resolver batches lookups for both populated and null keys", async () => {
  using db = new Database(":memory:");
  setup(db);
  const statements: string[] = [];

  const sql = makeClient(
    connection(db, (text) => {
      statements.push(text);
    })
  );

  const load = SqlResolver.request(findByGroup(people, "group"));

  const results = await Effect.runPromise(
    Effect.forEach([20, null, 10], load, { concurrency: "unbounded" }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql)
    )
  );

  expect(
    results.map((group) => group.map((row) => row.name).toSorted())
  ).toEqual([["Linus"], ["Margaret"], ["Ada", "Grace"]]);
  expect(statements).toHaveLength(1);
});

test("grouped query resolvers map structured requests and fail a missing group in the same batch", async () => {
  using db = new Database(":memory:");
  setup(db);
  let selects = 0;

  const sql = makeClient(
    connection(db, () => {
      selects += 1;
    })
  );

  const load = SqlResolver.request(
    from(people)
      .select({ groupId: people.c.group, name: people.c.name })
      .toResolver({
        mode: "grouped",
        request: Schema.Struct({ groupId: Schema.Int }),
        requestGroupKey: (request) => request.groupId,
        resultGroupKey: (row) => row.groupId ?? -1,
        batch: (base, keys) =>
          base
            .where(
              inArray(
                people.c.group,
                keys.map((key) => key.groupId)
              )
            )
            .orderBy(asc(people.c.name)),
      })
  );

  const program = Effect.forEach(
    [{ groupId: 10 }, { groupId: 99 }],
    (request) => Effect.result(load(request)),
    { concurrency: "unbounded" }
  );

  const [found, missing] = await Effect.runPromise(
    program.pipe(Effect.provideService(SqlClient.SqlClient, sql))
  );

  expect(found).toEqual(
    Result.succeed([
      { groupId: 10, name: "Ada" },
      { groupId: 10, name: "Grace" },
    ])
  );
  expect(missing).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "NoSuchElementError" },
  });
  expect(selects).toBe(1);
});

test("an ordered query resolver keeps result order and signals missing rows", async () => {
  using db = new Database(":memory:");
  setup(db);
  const statements: string[] = [];

  const sql = makeClient(
    connection(db, (text) => {
      statements.push(text);
    })
  );

  const load = SqlResolver.request(
    from(people).toResolver({
      mode: "ordered",
      request: people.c.id.schema,
      batch: (query, ids) =>
        query.where(inArray(people.c.id, ids)).orderBy(desc(people.c.id)),
    })
  );

  const values = await Effect.runPromise(
    Effect.gen(function* values() {
      const rows = yield* Effect.forEach([3, 1], load, {
        concurrency: "unbounded",
      });

      const missing = yield* Effect.flip(load(999));

      return { rows, missing };
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
  );

  expect(values.rows.map((row) => row.id)).toEqual([3, 1]);
  expect(values.missing._tag).toBe("ResultLengthMismatch");
  expect(statements).toHaveLength(2);
});

test.each([
  [
    "request",
    (sql: SqlClient.SqlClient) => {
      const load = SqlResolver.request(findById(people, "id"));

      return (id: number) =>
        Effect.provideService(load(id), SqlClient.SqlClient, sql);
    },
  ],
  [
    "batch callback",
    (sql: SqlClient.SqlClient) =>
      SqlResolver.request(
        from(people).toResolver({
          mode: "findById",
          request: people.c.id.schema,
          batch: (query, ids) =>
            query
              .where(inArray(people.c.id, ids))
              .pipe(Effect.provideService(SqlClient.SqlClient, sql)),
          resultId: (row) => row.id,
        })
      ),
  ],
] as const)(
  "concurrent requests inside a transaction use a separate batch with SQL client from the %s",
  async (_clientScope, makeLoad) => {
    const directory = mkdtempSync(path.join(tmpdir(), "eqb-resolver-"));

    try {
      const file = path.join(directory, "test.sqlite");
      using outside = new Database(file);
      using transaction = new Database(file);
      setup(outside);
      const reads: string[] = [];

      const sql = makeClient(
        connection(outside, () => {
          reads.push("outside");
        }),
        connection(transaction, (text) => {
          if (text.startsWith("SELECT")) {
            reads.push("transaction");
          }
        })
      );

      const load = makeLoad(sql);

      const results = await Effect.runPromise(
        Effect.gen(function* results() {
          const updated = yield* Deferred.make<undefined>();
          const outsideDone = yield* Deferred.make<undefined>();

          const read = Effect.forEach([1, 2], load, {
            concurrency: "unbounded",
          });

          return yield* Effect.all(
            [
              sql.withTransaction(
                Effect.gen(function* readInTransaction() {
                  yield* sql`UPDATE people SET name = 'Ada in transaction' WHERE id = 'id:1'`;
                  yield* Deferred.succeed(updated, undefined);

                  const rows = yield* read;
                  yield* Deferred.await(outsideDone);

                  return rows;
                })
              ),
              Effect.andThen(Deferred.await(updated), read).pipe(
                Effect.tap(() => Deferred.succeed(outsideDone, undefined))
              ),
            ],
            { concurrency: "unbounded" }
          );
        })
      );

      expect(results.map((batch) => batch.map((row) => row.name))).toEqual([
        ["Ada in transaction", "Grace"],
        ["Ada", "Grace"],
      ]);
      expect(reads.toSorted()).toEqual(["outside", "transaction"]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
);
