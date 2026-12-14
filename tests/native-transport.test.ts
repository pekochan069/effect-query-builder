import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Effect, Exit, Result, Schema } from "effect";
import { forEach } from "effect/Effect";
import { SqlClient, SqlResolver, Statement } from "effect/sql";

import {
  $notNull,
  bind,
  cast,
  deleteFrom,
  desc,
  defineSqlType,
  eq,
  findByGroup,
  findById,
  from,
  insertInto,
  jsonObject,
  max,
  min,
  multiset,
  raw,
  select,
  Table,
  update,
} from "../src/index.ts";
import type { TableSource } from "../src/table.ts";
import { sqliteLayer, testDatabase } from "./fixtures/sql-layers.ts";

const literal = (sql: string) => Statement.fragment([Statement.literal(sql)]);

test("encodes native write binds and rejects unsupported target dialects", async () => {
  const bound: string[] = [];

  const amount = defineSqlType({
    pg: {
      name: "numeric",
      castTarget: literal("numeric"),
      bind(value: string) {
        bound.push(value);

        return `0${value}`;
      },
    },
  });

  const ledger = Table.fromSchema(
    "ledger",
    Schema.Struct({
      amount: Schema.NullOr(Schema.NumberFromString),
      id: Schema.Int,
    }),
    { columns: { amount: { nativeType: amount, sqlType: { sqlite: "TEXT" } } } }
  );

  const insert = insertInto(ledger).values([
    { amount: 12, id: 1 },
    { amount: null, id: 2 },
  ]);

  expect(await Effect.runPromise(insert.compile("pg"))).toEqual({
    params: ["012", 1, null, 2],
    sql: 'INSERT INTO "ledger" ("amount", "id") VALUES (CAST($1 AS numeric), $2), (CAST($3 AS numeric), $4)',
  });

  const fallback = await Effect.runPromise(insert.compile("sqlite"));

  expect(fallback.params).toEqual(["12", 1, null, 2]);

  const updated = await Effect.runPromise(
    update(ledger).set({ amount: 3 }).compile("pg")
  );

  expect(updated.params).toEqual(["03"]);

  const upserted = await Effect.runPromise(
    insertInto(ledger)
      .values({ amount: 14, id: 3 })
      .onConflictDoUpdate("id", { amount: 7 })
      .compile("pg")
  );

  expect(upserted.params).toEqual(["014", 3, "07"]);
  expect(bound).toEqual(["12", "3", "14", "7"]);

  type RuntimeTable = TableSource & Pick<typeof ledger, "insert" | "update">;

  const unsupported = [
    insertInto<RuntimeTable>(ledger).values({ amount: 99, id: 3 }),
    update<RuntimeTable>(ledger).set({ amount: 99 }),
    deleteFrom<RuntimeTable>(ledger),
  ];

  const results = await Effect.runPromise(
    forEach(unsupported, (query) => Effect.exit(query.compile("mysql")))
  );

  for (const result of results) {
    expect(Exit.isFailure(result)).toBe(true);
    expect(String(result)).toContain("ledger.amount");
  }

  expect(bound).toEqual(["12", "3", "14", "7"]);
});

testDatabase(
  "uses native binds on already encoded table resolver requests",
  sqliteLayer,
  Effect.gen(function* testResolverBinding() {
    const bound: string[] = [];

    const code = defineSqlType({
      sqlite: {
        name: "TEXT",
        castTarget: literal("TEXT"),
        operators: { "=": [] },
        bind(value: string) {
          bound.push(value);

          return value.padStart(3, "0");
        },
      },
    });

    const lookup = Table.fromSchema(
      "lookup",
      Schema.Struct({ code: Schema.NumberFromString, id: Schema.Int }),
      { columns: { code: { nativeType: code } } }
    );

    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE lookup (id INTEGER, code TEXT)`;
    yield* sql`INSERT INTO lookup VALUES (1, '007'), (2, '009'), (3, '009')`;

    const id = SqlResolver.request(findById(lookup, "code"));
    const group = SqlResolver.request(findByGroup(lookup, "code"));
    const results = yield* Effect.result(id(7));

    expect(results).toEqual(Result.succeed({ code: 7, id: 1 }));
    expect(yield* group(9)).toEqual([
      { code: 9, id: 2 },
      { code: 9, id: 3 },
    ]);
    expect(bound).toEqual(["7", "9"]);
  })
);

testDatabase(
  "reads native projections at final SELECT, RETURNING and nested JSON boundaries",
  sqliteLayer,
  Effect.gen(function* testProjectionReads() {
    const sql = yield* SqlClient.SqlClient;

    const value = defineSqlType({
      sqlite: {
        name: "TEXT",
        operators: { "=": [] },
        read: (column) => sql`COALESCE(UPPER(${column}) || '!', 'unexpected')`,
      },
    });

    const values = Table.fromSchema(
      "sample",
      Schema.Struct({ id: Schema.Int, value: Schema.NullOr(Schema.String) }),
      { columns: { value: { nativeType: value } } }
    );

    const keys = Table.fromSchema("keys", Schema.Struct({ id: Schema.Int }));
    yield* sql`CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT)`;
    yield* sql`CREATE TABLE keys (id INTEGER)`;
    yield* sql`INSERT INTO keys VALUES (1), (5)`;

    expect(
      yield* insertInto(values)
        .values([
          { id: 3, value: "b" },
          { id: 2, value: "A" },
          { id: 1, value: "a" },
          { id: 4, value: null },
        ])
        .returning()
    ).toEqual([
      { id: 3, value: "B!" },
      { id: 2, value: "A!" },
      { id: 1, value: "A!" },
      { id: 4, value: null },
    ]);

    const projected = from(values).select({ value: values.c.value });
    const ordered = projected.orderBy(values.c.id);

    const order = [
      { value: "A!" },
      { value: "A!" },
      { value: "B!" },
      { value: null },
    ];

    expect(yield* ordered).toEqual(order);
    expect(yield* ordered.findOne()).toEqual({ value: "A!" });
    expect(yield* projected.distinct()).toHaveLength(4);
    expect(yield* projected.union(projected)).toHaveLength(4);
    expect(
      (yield* projected
        .where(eq(values.c.id, 1))
        .union(projected.where(eq(values.c.id, 2)))
        .findOne()).value
    ).toBe("A!");

    const derived = projected.as("derived");
    const parameter = yield* bind(values.c.value, "a", "sqlite");
    expect(yield* from(derived).where(eq(derived.c.value, parameter))).toEqual([
      { value: "A!" },
    ]);

    expect(
      yield* from(keys)
        .leftJoin(values, eq(keys.c.id, values.c.id))
        .select({ id: keys.c.id, row: values })
        .orderBy(keys.c.id)
    ).toEqual([
      { id: 1, row: { id: 1, value: "A!" } },
      { id: 5, row: null },
    ]);

    expect(
      yield* select({ many: multiset(ordered), one: jsonObject(ordered) })
    ).toEqual([{ many: order, one: { value: "A!" } }]);
  })
);

test("requires matching native SQL identities across set operands", () => {
  const networks = Table.fromSchema(
    "networks",
    Schema.Struct({ address: Schema.String, prefix: Schema.String }),
    {
      columns: {
        address: { nativeType: defineSqlType({ pg: { name: "inet" } }) },
        prefix: { nativeType: defineSqlType({ pg: { name: "cidr" } }) },
      },
    }
  );

  const addresses = from(networks).select({ value: networks.c.address });
  const prefixes = from(networks).select({ value: networks.c.prefix });

  expect(() => prefixes.union(addresses).compile("pg")).toThrow(
    "Set operation operands must have matching native SQL types on pg"
  );
});

testDatabase(
  "decodes native maxima and minima with the operand read hook",
  sqliteLayer,
  Effect.gen(function* testExtremaReaders() {
    const sql = yield* SqlClient.SqlClient;

    const value = defineSqlType({
      sqlite: {
        name: "INTEGER",
        read: (column) => sql`CAST(${column} AS TEXT)`,
      },
    });

    const measurements = Table.fromSchema(
      "measurements",
      Schema.Struct({ value: Schema.NumberFromString }),
      { columns: { value: { nativeType: value } } }
    );

    yield* sql`CREATE TABLE measurements (value INTEGER)`;
    yield* sql`INSERT INTO measurements VALUES (20), (3)`;

    const values = yield* Effect.result(
      from(measurements).select({
        min: min(measurements.c.value),
        max: max(measurements.c.value),
      })
    );

    expect(values).toEqual(Result.succeed([{ min: 3, max: 20 }]));
  })
);

testDatabase(
  "keeps native INSERT SELECT values raw until computed RETURNING",
  sqliteLayer,
  Effect.gen(function* testCopyProjection() {
    const sql = yield* SqlClient.SqlClient;

    const value = defineSqlType({
      sqlite: {
        name: "TEXT",
        castTarget: literal("TEXT"),
        read: (column) => sql`UPPER(${column}) || '!'`,
      },
    });

    const schema = Schema.Struct({ value: Schema.NullOr(Schema.String) });
    const options = { columns: { value: { nativeType: value } } };
    const source = Table.fromSchema("sample", schema, options);
    const target = Table.fromSchema("copied", schema, options);

    yield* sql`CREATE TABLE sample (value TEXT)`;
    yield* sql`CREATE TABLE copied (value TEXT)`;
    yield* sql`INSERT INTO sample VALUES ('a'), (NULL)`;

    expect(
      yield* insertInto(target)
        .fromSelect(from(source))
        .returning({
          value: cast(target.c.value, value, Schema.String),
        })
    ).toEqual([{ value: "A!" }, { value: null }]);
    expect(yield* sql`SELECT value FROM copied ORDER BY rowid`).toEqual([
      { value: "a" },
      { value: null },
    ]);
  })
);

test("evaluates SQLite native read inputs once across result boundaries", async () => {
  using db = new Database(":memory:");

  let calls = 0;
  db.function("next_value", {}, () => {
    calls += 1;

    return calls % 2 === 1 ? "value" : null;
  });
  db.run("CREATE TABLE records (id INTEGER)");
  db.run("INSERT INTO records VALUES (1), (2), (3), (4)");

  const type = defineSqlType({
    sqlite: {
      name: "TEXT",
      castTarget: literal("TEXT"),
      read: (column) =>
        Statement.fragment([
          Statement.literal("COALESCE("),
          ...column.segments,
          Statement.literal(", 'unexpected')"),
        ]),
    },
  });

  const records = Table.fromSchema(
    "records",
    Schema.Struct({ id: Schema.Int })
  );

  const { id } = records.c;
  const rawValue = cast(literal("next_value()"), type, Schema.String);
  const values = from(records).select({ id, value: rawValue });
  const ordered = values.orderBy(id);
  const derived = values.as("derived");
  const nested = select({ child: multiset(values) });

  const expected = [
    [1, "value"],
    [2, null],
    [3, "value"],
    [4, null],
  ];

  const terminalQueries = [ordered, from(derived).orderBy(derived.c.id)];

  for (const query of terminalQueries) {
    calls = 0;
    const { sql } = query.compile("sqlite");
    expect(db.query(sql).values()).toEqual(expected);
    expect(calls).toBe(4);
  }

  calls = 0;
  const { sql } = nested.compile("sqlite");
  const rows = db.query(sql).values();
  expect(rows).toHaveLength(1);

  const decode = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Array(Schema.Record(Schema.String, Schema.Unknown))
    )
  );

  expect(decode(rows[0]?.[0]).map(Object.values)).toEqual(expected);
  expect(calls).toBe(4);

  db.run("CREATE TABLE written (id INTEGER PRIMARY KEY) WITHOUT ROWID");

  const written = Table.fromSchema(
    "written",
    Schema.Struct({ id: Schema.Int })
  );

  const insert = insertInto(written)
    .values([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }])
    .returning({ value: rawValue });

  calls = 0;
  const compiled = await Effect.runPromise(insert.compile("sqlite"));

  const params = Schema.decodeUnknownSync(Schema.Array(Schema.Number))(
    compiled.params
  );

  const expectedValues = [["value"], [null], ["value"], [null]];

  expect(db.query(compiled.sql).values(...params)).toEqual(expectedValues);
  expect(calls).toBe(4);

  const unmapped = Table.fromSchema("records", Schema.Struct({}));
  const remove = deleteFrom(unmapped).returning({ value: rawValue });

  calls = 0;
  const deleted = await Effect.runPromise(remove.compile("sqlite"));
  expect(db.query(deleted.sql).values()).toEqual(expectedValues);
  expect(calls).toBe(4);
});

testDatabase(
  "preserves positional ORDER BY across native reads",
  sqliteLayer,
  Effect.gen(function* testPositionalOrder() {
    const sql = yield* SqlClient.SqlClient;

    const nativeType = defineSqlType({
      sqlite: { name: "INTEGER", read: (column) => column },
    });

    const values = Table.fromSchema(
      "sample",
      Schema.Struct({ x: Schema.Int }),
      {
        columns: { x: { nativeType } },
      }
    );

    yield* sql`CREATE TABLE sample (x INTEGER)`;
    yield* sql`INSERT INTO sample VALUES (2), (1), (3)`;

    const query = from(values);
    expect(yield* query.orderBy(literal("1")).limit(1)).toEqual([{ x: 1 }]);

    const projected = query.select({
      fixed: raw(Schema.Int, literal("0")),
      x: values.c.x,
    });

    expect(yield* projected.orderBy(desc(literal(" ((2)) "))).limit(1)).toEqual(
      [{ fixed: 0, x: 3 }]
    );

    for (const position of ["+2", "0x2", "2 /* x */"]) {
      expect(
        yield* projected.orderBy(desc(literal(position))).limit(1)
      ).toEqual([{ fixed: 0, x: 3 }]);
    }

    const invalid = query.orderBy(literal("x + 0"), literal("2"));
    expect(Exit.isFailure(yield* Effect.exit(invalid))).toBe(true);

    const parameter = sql`${1}`;
    expect(yield* query.orderBy(parameter, desc(values.c.x)).limit(1)).toEqual([
      { x: 3 },
    ]);
  })
);

testDatabase(
  "$notNull keeps the native read hook across a derived projection",
  sqliteLayer,
  Effect.gen(function* requiredNativeColumn() {
    const sql = yield* SqlClient.SqlClient;

    const value = defineSqlType({
      sqlite: {
        name: "TEXT",
        read: (column) => sql`UPPER(${column}) || '!'`,
      },
    });

    const samples = Table.fromSchema(
      "samples",
      Schema.Struct({ value: Schema.NullOr(Schema.String) }),
      { columns: { value: { nativeType: value } } }
    );

    yield* sql`CREATE TABLE samples (value TEXT)`;
    yield* sql`INSERT INTO samples VALUES ('ok')`;

    const required = from(samples).select({ value: $notNull(samples.c.value) });

    expect(yield* from(required.as("derived"))).toEqual([{ value: "OK!" }]);
  })
);
