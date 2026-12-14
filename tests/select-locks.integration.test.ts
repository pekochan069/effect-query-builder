import { expect, test } from "bun:test";

import { Effect, Schema, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { desc, eq, from, Table } from "../src/index.ts";
import * as pg from "../src/pg.ts";
import {
  mysql8Layer,
  postgresLayer,
  testDatabase,
} from "./fixtures/sql-layers.ts";

testDatabase(
  "PostgreSQL DISTINCT ON returns the latest revision of each document",
  postgresLayer,
  Effect.gen(function* distinctRevisions() {
    const sql = yield* SqlClient.SqlClient;

    const revisions = Table.fromSchema(
      "eqb_revisions",
      Schema.Struct({ document: Schema.Int, revision: Schema.Int })
    );

    yield* sql`CREATE TEMPORARY TABLE eqb_revisions (document INT, revision INT)`;
    yield* sql`INSERT INTO eqb_revisions VALUES (2, 3), (1, 1), (2, 1), (1, 2)`;

    expect(
      yield* pg
        .from(revisions)
        .distinctOn(revisions.c.document)
        .orderBy(revisions.c.document, desc(revisions.c.revision))
    ).toEqual([
      { document: 1, revision: 2 },
      { document: 2, revision: 3 },
    ]);
  })
);

for (const [database, layer, error] of [
  ["PostgreSQL", postgresLayer, { code: "55P03" }],
  ["MySQL", mysql8Layer, { errno: 3572 }],
] as const) {
  const name = `${database} allows shared locks but SKIP LOCKED and NOWAIT prevent conflicting updates`;

  if (layer === undefined) {
    test.skip(name);
    continue;
  }

  const contenderLayer: Layer.Layer<SqlClient.SqlClient, unknown> = layer;

  testDatabase(
    name,
    layer,
    Effect.scoped(
      Effect.gen(function* lockRows() {
        const holder = yield* SqlClient.SqlClient;

        const jobs = Table.fromSchema(
          `eqb_jobs_${crypto.randomUUID().replaceAll("-", "")}`,
          Schema.Struct({ id: Schema.Int })
        );

        const table = holder(jobs.name);
        const first = from(jobs).where(eq(jobs.c.id, 1));

        yield* Effect.acquireRelease(
          holder`CREATE TABLE ${table} (id INT PRIMARY KEY)`,
          () => Effect.orDie(holder`DROP TABLE ${table}`)
        );
        yield* holder`INSERT INTO ${table} VALUES (1), (2)`;

        const contend = Effect.gen(function* contend() {
          const other = yield* SqlClient.SqlClient;

          return yield* other.withTransaction(
            Effect.gen(function* tryLocks() {
              yield* database === "PostgreSQL"
                ? other`SET LOCAL statement_timeout = '1s'`
                : other`SET innodb_lock_wait_timeout = 1`;
              expect(yield* first.forShare().nowait()).toEqual([{ id: 1 }]);
              expect(yield* from(jobs).forUpdate().skipLocked()).toEqual([
                { id: 2 },
              ]);

              const result = yield* Effect.result(
                other.withTransaction(first.forUpdate().nowait())
              );

              expect(result).toMatchObject({
                _tag: "Failure",
                failure: { reason: { cause: error } },
              });
            })
          );
        }).pipe(Effect.provide(Layer.fresh(contenderLayer)));

        yield* holder.withTransaction(
          Effect.gen(function* holdShareLock() {
            expect(yield* first.forShare()).toEqual([{ id: 1 }]);
            yield* contend;
          })
        );
      })
    )
  );
}
