import { expect } from "bun:test";

import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { desc, Table } from "../src/index.ts";
import * as pg from "../src/pg.ts";
import { postgresLayer, testDatabase } from "./fixtures/sql-layers.ts";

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
