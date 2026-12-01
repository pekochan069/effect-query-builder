import { expect, test } from "bun:test";

import { PgTypes } from "@effect/sql-pg";
import { Effect, Result, Schema } from "effect";
import { Model } from "effect/schema";
import { SqlClient, SqlResolver } from "effect/sql";

import { add, eq, findById, raw, Table } from "../src/index.ts";
import * as mysql from "../src/mysql.ts";
import * as pg from "../src/pg.ts";
import * as sqlite from "../src/sqlite.ts";
import {
  mariadbLayer,
  mysql8Layer,
  postgresLayer,
  sqliteLayer,
  testDatabase,
} from "./fixtures/sql-layers.ts";

class Account extends Model.Class<Account>("Account")({
  active: Model.BooleanSqlite,
  id: Schema.Int,
  name: Schema.String,
}) {}

const accounts = Table.fromModel("eqb_accounts", Account);

testDatabase(
  "SQLite resolves model rows inside transactions and persists only committed writes",
  sqliteLayer,
  Effect.gen(function* sqliteTransactions() {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE eqb_accounts (id INT PRIMARY KEY, active INT NOT NULL, name TEXT NOT NULL)`;

    const load = SqlResolver.request(findById(accounts, "id"));
    const initial = { active: true, id: 1, name: "Ada" };
    const edited = { ...initial, active: false, name: "Grace" };

    const committed = yield* sql.withTransaction(
      Effect.gen(function* commit() {
        expect(
          yield* sqlite.insertInto(accounts).values(initial).returning()
        ).toEqual([new Account(initial)]);
        yield* sqlite
          .update(accounts)
          .set({ active: false, name: "Grace" })
          .where(eq(accounts.c.id, 1));

        return yield* load(1);
      })
    );

    expect(committed).toEqual(new Account(edited));
    expect(yield* sqlite.from(accounts)).toEqual([new Account(edited)]);

    const rolledBack = yield* Effect.result(
      sql.withTransaction(
        Effect.gen(function* rollback() {
          expect(
            yield* sqlite
              .deleteFrom(accounts)
              .where(eq(accounts.c.id, 1))
              .returning()
          ).toEqual([new Account(edited)]);
          expect(yield* sqlite.from(accounts)).toEqual([]);

          return yield* Effect.fail("rollback");
        })
      )
    );

    expect(rolledBack).toEqual(Result.fail("rollback"));
    expect(yield* sqlite.from(accounts)).toEqual([new Account(edited)]);
  })
);

const documents = Table.fromSchema(
  "eqb_documents",
  Schema.Struct({
    id: Schema.Int,
    name: Schema.String,
    payload: Schema.Json,
  })
);

testDatabase(
  "PostgreSQL returns inserted and updated rows and filters JSONB with ILIKE",
  postgresLayer,
  Effect.gen(function* postgresWrites() {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TEMPORARY TABLE eqb_documents (id INT PRIMARY KEY, name TEXT NOT NULL, payload JSONB NOT NULL)`;

    const jsonb = (payload: Schema.Json) =>
      raw(Schema.Json, sql`${PgTypes.jsonb(payload)}`);

    const updated = {
      id: 1,
      name: "Checked Report",
      payload: { label: "ready", items: [4, 5] },
    };

    expect(
      yield* pg
        .insertInto(documents)
        .values([
          {
            id: 1,
            name: "Draft",
            payload: jsonb({ label: "draft", items: [1] }),
          },
          {
            id: 2,
            name: "Archived",
            payload: jsonb({ label: "ready", items: [2] }),
          },
          {
            id: 3,
            name: "Other Report",
            payload: jsonb({ label: "draft", items: [3] }),
          },
        ])
        .returning({ id: documents.c.id })
    ).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);

    expect(
      yield* pg
        .insertInto(documents)
        .values({ ...updated, payload: jsonb(updated.payload) })
        .onConflictDoUpdate("id", ({ incoming }) => ({
          name: incoming("name"),
          payload: incoming("payload"),
        }))
        .returning()
    ).toEqual([updated]);

    expect(
      yield* pg
        .from(documents)
        .where(pg.ilike(documents.c.name, "%REPORT"))
        .where(pg.jsonbContains(documents.c.payload, { label: "ready" }))
        .select({
          label: pg.jsonbText(documents.c.payload, "label"),
          items: pg.jsonbGet(
            documents.c.payload,
            "items",
            Schema.Array(Schema.Int)
          ),
        })
    ).toEqual([{ label: "ready", items: [4, 5] }]);
  })
);

const counters = Table.withNaming("snake_case").fromSchema(
  "eqb_dialect_counters",
  Schema.Struct({
    hitCount: Schema.Int,
    itemId: Schema.Int,
  })
);

const firstCount = { hitCount: 4, itemId: 1 };
const nextCount = { hitCount: 3, itemId: 1 };
const untouchedCount = { hitCount: 10, itemId: 2 };
const countResult = { hitCount: 7 };

const mysqlUpsert = mysql
  .insertInto(counters)
  .values(nextCount)
  .onDuplicateKeyUpdate(({ incoming, target }) => ({
    hitCount: add(target.c.hitCount, incoming("hitCount")),
  }));

const mariaUpsert = mysql.mariadb
  .insertInto(counters)
  .values(nextCount)
  .onDuplicateKeyUpdate(({ incoming, target }) => ({
    hitCount: add(target.c.hitCount, incoming("hitCount")),
  }))
  .returning({ hitCount: counters.c.hitCount });

const mariaDelete = mysql.mariadb
  .deleteFrom(counters)
  .where(eq(counters.c.itemId, 1))
  .returning({ hitCount: counters.c.hitCount });

test("snapshots MySQL upsert and MariaDB returning SQL with its ordered binds", () => {
  expect(Effect.runSync(mysqlUpsert.compile("mysql"))).toMatchInlineSnapshot(`
    {
      "params": [
        3,
        1,
      ],
      "sql": "INSERT INTO \`eqb_dialect_counters\` (\`hit_count\`, \`item_id\`) VALUES (?, ?) ON DUPLICATE KEY UPDATE \`hit_count\` = (\`eqb_dialect_counters\`.\`hit_count\` + VALUES(\`hit_count\`))",
    }
  `);
  expect(Effect.runSync(mariaUpsert.compile("mysql"))).toMatchInlineSnapshot(`
    {
      "params": [
        3,
        1,
      ],
      "sql": "INSERT INTO \`eqb_dialect_counters\` (\`hit_count\`, \`item_id\`) VALUES (?, ?) ON DUPLICATE KEY UPDATE \`hit_count\` = (\`eqb_dialect_counters\`.\`hit_count\` + VALUES(\`hit_count\`)) RETURNING \`eqb_dialect_counters\`.\`hit_count\` AS \`__eqb_0\`",
    }
  `);
  expect(Effect.runSync(mariaDelete.compile("mysql"))).toMatchInlineSnapshot(`
    {
      "params": [
        1,
      ],
      "sql": "DELETE FROM \`eqb_dialect_counters\` WHERE (\`eqb_dialect_counters\`.\`item_id\` = ?) RETURNING \`eqb_dialect_counters\`.\`hit_count\` AS \`__eqb_0\`",
    }
  `);
});

const seedCounters = Effect.gen(function* seedCounters() {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TEMPORARY TABLE eqb_dialect_counters (item_id INT PRIMARY KEY, hit_count INT NOT NULL)`;
  yield* mysql.insertInto(counters).values([firstCount, untouchedCount]);
});

testDatabase(
  "MySQL updates duplicate keys and reads the stored row",
  mysql8Layer,
  Effect.gen(function* mysqlWrites() {
    yield* seedCounters;
    yield* mysqlUpsert;
    expect(yield* mysql.from(counters).orderBy(counters.c.itemId)).toEqual([
      { ...firstCount, ...countResult },
      untouchedCount,
    ]);
  })
);

testDatabase(
  "MariaDB returns rows from duplicate-key inserts and deletes",
  mariadbLayer,
  Effect.gen(function* mariaWrites() {
    yield* seedCounters;
    expect(yield* mariaUpsert).toEqual([countResult]);
    expect(yield* mariaDelete).toEqual([countResult]);
    expect(yield* mysql.from(counters)).toEqual([untouchedCount]);
  })
);
