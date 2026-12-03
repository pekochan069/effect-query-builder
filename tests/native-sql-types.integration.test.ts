import { expect } from "bun:test";

import { PgTypes } from "@effect/sql-pg";
import { Effect, Option, Result, Schema, Stream } from "effect";
import { Model } from "effect/schema";
import { SqlClient } from "effect/sql";

import { createTable, dropTable } from "../src/ddl.ts";
import {
  alias,
  asc,
  bind,
  cast,
  defineSqlType,
  eq,
  from,
  insertInto,
  jsonObject,
  multiset,
  select,
  sqlOperator,
  Table,
  update,
} from "../src/index.ts";
import { mariadb } from "../src/mysql.ts";
import { jsonbContains, jsonbGet, jsonbHasKey, jsonbText } from "../src/pg.ts";
import { Pair, pairCodec, PairEntry } from "./fixtures/native-pair-codec.ts";
import {
  mariadbLayer,
  mysql8Layer,
  pgvectorLayer,
  postgresCodecLayer,
  postgresLayer,
  testDatabase,
} from "./fixtures/sql-layers.ts";

testDatabase(
  "PostgreSQL projects a schema-qualified composite through casts and JSON",
  postgresLayer,
  Effect.scoped(
    Effect.gen(function* compositeProjection() {
      const sql = yield* SqlClient.SqlClient;

      yield* Effect.acquireRelease(
        sql`CREATE SCHEMA "eqb Native Projection"`,
        () =>
          sql`DROP SCHEMA "eqb Native Projection" CASCADE`.pipe(Effect.orDie)
      );
      yield* sql`CREATE TYPE "eqb Native Projection"."Point Pair" AS (x int4, y int4)`;

      const pointType = defineSqlType({
        pg: {
          name: ["eqb Native Projection", "Point Pair"],
          castTarget: sql`"eqb Native Projection"."Point Pair"`,
          bind: ({ x, y }: typeof Pair.Encoded) => `(${x ?? ""},${y ?? ""})`,
          operators: { "=": [] },
          read: (column) => sql`to_jsonb(${column})`,
        },
      });

      const options = { columns: { point: { nativeType: pointType } } };

      const points = Table.fromSchema(
        { schema: "eqb Native Projection", name: "points" },
        Schema.Struct({ id: Schema.Int, point: Schema.NullOr(Pair) }),
        options
      );

      const models = Table.fromModel(
        { schema: "eqb Native Projection", name: "models" },
        PairEntry,
        options
      );

      yield* createTable(points);
      yield* createTable(models);

      const point = { x: 7, y: -2 };

      const rows = [
        { id: 1, point },
        { id: 2, point: { x: null, y: null } },
        { id: 3, point: null },
      ];

      expect(yield* insertInto(points).values(rows).returning()).toEqual(rows);
      expect(yield* from(points).orderBy(asc(points.c.id))).toEqual(rows);
      expect(
        yield* from(points)
          .orderBy(asc(points.c.id))
          .stream()
          .pipe(Stream.runCollect)
      ).toEqual(rows);

      const derived = alias(from(points).as("inner_points"), "derived_points");
      const value = yield* bind(derived.c.point, point, "pg");
      const match = from(derived).where(eq(derived.c.point, value));
      const ordered = from(derived).orderBy(asc(derived.c.id));

      const nested = { one: jsonObject(match), many: multiset(ordered) };

      expect(yield* from(points).select(nested).findOne()).toEqual({
        one: { id: 1, point },
        many: rows,
      });

      const model = new PairEntry({ id: 1, point });
      expect(yield* insertInto(models).values(model).returning()).toEqual([
        model,
      ]);

      const edited = new PairEntry({ id: 1, point: { x: 4, y: 9 } });
      expect(
        yield* update(models)
          .set({ point: edited.point })
          .where(eq(models.c.id, 1))
          .returning()
      ).toEqual([edited]);
      expect(yield* from(models)).toEqual([edited]);
      expect(
        yield* from(models).select({
          point: cast(models.c.point, pointType, Schema.NullOr(Pair)),
        })
      ).toEqual([{ point: edited.point }]);
    })
  )
);

testDatabase(
  "PostgreSQL round-trips a composite scalar and array with client-local binary codecs",
  postgresLayer,
  Effect.scoped(
    Effect.gen(function* compositeCodec() {
      const sql = yield* SqlClient.SqlClient;

      yield* Effect.acquireRelease(sql`CREATE SCHEMA "eqb Native Binary"`, () =>
        sql`DROP SCHEMA "eqb Native Binary" CASCADE`.pipe(Effect.orDie)
      );
      yield* sql`CREATE TYPE "eqb Native Binary"."Point Pair" AS (x int4, y int4)`;

      const [ids] = yield* sql<{ oid: number; arrayOid: number }>`
        SELECT oid, typarray AS "arrayOid"
        FROM pg_type
        WHERE oid = '"eqb Native Binary"."Point Pair"'::regtype
      `;

      if (ids === undefined) {
        return yield* Effect.die(
          "PostgreSQL did not return the composite OIDs"
        );
      }

      const { oid, arrayOid } = ids;
      const types = PgTypes.makeRegistry();
      types.register(oid, pairCodec, { arrayOid });

      const layer = postgresCodecLayer(types);

      if (layer === undefined) {
        return yield* Effect.die(
          "PostgreSQL test URL did not configure the codec client"
        );
      }

      const point = defineSqlType({
        pg: {
          name: ["eqb Native Binary", "Point Pair"],
          bind: (value: typeof Pair.Encoded) =>
            ({
              [PgTypes.ParameterTypeId]: PgTypes.ParameterTypeId,
              oid,
              value,
            }) satisfies PgTypes.Parameter,
        },
      });

      const points = defineSqlType({
        pg: {
          name: ["eqb Native Binary", "Point Pair"],
          array: true,
          bind: (values: readonly (typeof Pair.Encoded)[]) =>
            Result.getOrThrow(PgTypes.array(values, oid, types)),
        },
      });

      const entries = Table.fromSchema(
        { schema: "eqb Native Binary", name: "entries" },
        Schema.Struct({
          id: Schema.Int,
          point: Pair,
          points: Schema.Array(Pair),
        }),
        {
          columns: {
            point: { nativeType: point },
            points: { nativeType: points },
          },
        }
      );

      const row = {
        id: 1,
        point: { x: -3, y: 8 },
        points: [
          { x: 1, y: null },
          { x: null, y: -5 },
        ],
      };

      return yield* Effect.gen(function* registeredConnection() {
        yield* createTable(entries);
        expect(yield* insertInto(entries).values(row).returning()).toEqual([
          row,
        ]);
        expect(yield* from(entries)).toEqual([row]);
      }).pipe(Effect.provide(layer));
    })
  )
);

testDatabase(
  "PostgreSQL creates vector(3) and returns a typed pgvector distance",
  pgvectorLayer,
  Effect.scoped(
    Effect.gen(function* vectorDistance() {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`CREATE EXTENSION IF NOT EXISTS vector`;
      yield* Effect.acquireRelease(sql`CREATE SCHEMA eqb_native_vectors`, () =>
        sql`DROP SCHEMA eqb_native_vectors CASCADE`.pipe(Effect.orDie)
      );

      const Vector = Schema.fromJsonString(
        Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite])
      );

      const vector = defineSqlType({
        pg: {
          name: "vector",
          modifiers: [3],
          castTarget: sql`vector(3)`,
          operators: { "<->": [] },
          read: (column) => sql`${column}::text`,
        },
      });

      const distanceType = defineSqlType({
        pg: {
          name: "double precision",
          castTarget: sql`double precision`,
          operators: { "=": [] },
        },
      });

      const items = Table.fromSchema(
        { schema: "eqb_native_vectors", name: "items" },
        Schema.Struct({ id: Schema.Int, embedding: Vector }),
        { columns: { embedding: { nativeType: vector } } }
      );

      yield* createTable(items);
      expect(
        yield* sql`
          SELECT format_type(atttypid, atttypmod) AS type
          FROM pg_attribute
          WHERE attrelid = 'eqb_native_vectors.items'::regclass AND attname = 'embedding'
        `
      ).toEqual([{ type: "vector(3)" }]);

      const origin = [0, 0, 0] satisfies typeof Vector.Type;
      const offset = [3, 4, 0] satisfies typeof Vector.Type;

      const rows = [
        { id: 1, embedding: origin },
        { id: 2, embedding: offset },
      ];

      expect(yield* insertInto(items).values(rows).returning()).toEqual(rows);
      expect(yield* from(items).orderBy(asc(items.c.id))).toEqual(rows);

      const target = yield* bind(items.c.embedding, origin, "pg");

      const distance = sqlOperator(
        "<->",
        items.c.embedding,
        target,
        Schema.Finite,
        distanceType
      );

      const results = from(items)
        .select({ distance, id: items.c.id })
        .orderBy(asc(distance));

      expect(yield* results).toEqual([
        { distance: 0, id: 1 },
        { distance: 5, id: 2 },
      ]);

      const ranked = results.as("ranked_vectors");
      expect(
        yield* from(ranked).where(
          eq(ranked.c.distance, cast(5, distanceType, Schema.Finite))
        )
      ).toEqual([{ distance: 5, id: 2 }]);
    })
  )
);

const Address = Schema.IpInterfaceFromString;
const Prefix = Schema.IpNetworkFromString;
const defaultPrefix = "203.0.113.0/24";

const addressFromString = Schema.decodeUnknownSync(Address);
const prefixFromString = Schema.decodeUnknownSync(Prefix);

class NetworkEntry extends Model.Class<NetworkEntry>("NetworkEntry")({
  id: Schema.Int,
  address: Model.FieldOption(Address),
  prefix: Model.Field({
    select: Prefix.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed(defaultPrefix))
    ),
    insert: Schema.optionalKey(Prefix),
    update: Prefix,
  }),
}) {}

testDatabase(
  "PostgreSQL compares IPv4 and IPv6 network types through Model variants",
  postgresLayer,
  Effect.scoped(
    Effect.gen(function* networkQueries() {
      const sql = yield* SqlClient.SqlClient;

      yield* Effect.acquireRelease(sql`CREATE SCHEMA eqb_native_networks`, () =>
        sql`DROP SCHEMA eqb_native_networks CASCADE`.pipe(Effect.orDie)
      );

      const inet = defineSqlType({
        pg: {
          name: "inet",
          castTarget: sql`inet`,
          operators: { "=": ["cidr"], "<<": ["cidr"], "&&": ["cidr"] },
        },
      });

      const cidr = defineSqlType({
        pg: { name: "cidr", castTarget: sql`cidr`, operators: { "=": [] } },
      });

      const networks = Table.fromModel(
        { schema: "eqb_native_networks", name: "networks" },
        NetworkEntry,
        {
          columns: {
            address: { nativeType: inet },
            prefix: { nativeType: cidr, default: "'203.0.113.0/24'::cidr" },
          },
        }
      );

      yield* createTable(networks);

      const ipv4 = prefixFromString("192.0.2.0/24");
      const ipv6 = prefixFromString("2001:db8::/64");

      const first = {
        id: 1,
        address: Option.some(addressFromString("192.0.2.0/24")),
        prefix: ipv4,
      };

      const second = {
        id: 2,
        address: Option.some(addressFromString("192.0.2.0/25")),
        prefix: ipv4,
      };

      const third = {
        id: 3,
        address: Option.some(addressFromString("2001:db8::50/64")),
        prefix: ipv6,
      };

      const omitted = { id: 4, address: Option.none() };

      const decodedDefault = Schema.decodeUnknownSync(NetworkEntry)({
        id: 4,
        address: null,
      });

      expect(decodedDefault.prefix).toEqual(prefixFromString(defaultPrefix));

      const explicit = [
        new NetworkEntry(first),
        new NetworkEntry(second),
        new NetworkEntry(third),
      ];

      const rows = [...explicit, decodedDefault];

      expect(
        yield* insertInto(networks)
          .values([first, second, third, omitted])
          .returning()
      ).toEqual(rows);

      const table = from(networks);
      expect(yield* table.orderBy(asc(networks.c.id))).toEqual(rows);

      const derived = table.select({ ...networks.c }).as("projected_networks");
      const projected = from(derived);

      const interfaceParam = yield* bind(
        derived.c.address,
        first.address,
        "pg"
      );

      const prefixParam = yield* bind(derived.c.prefix, ipv4, "pg");
      const { address, prefix, id } = derived.c;

      const equalAddress = projected.where(eq(address, interfaceParam));
      expect(yield* equalAddress).toEqual([first]);
      expect(
        yield* projected.where(eq(prefix, prefixParam)).orderBy(asc(id))
      ).toEqual([first, second]);
      expect(yield* projected.where(eq(address, prefix))).toEqual([first]);

      const strictSubnet = sqlOperator("<<", address, prefix, Schema.Boolean);
      expect(yield* projected.where(strictSubnet)).toEqual([second]);
      const overlaps = sqlOperator("&&", address, prefix, Schema.Boolean);
      expect(yield* projected.where(overlaps).orderBy(asc(id))).toEqual([
        first,
        second,
        third,
      ]);

      const masked = cast(address, cidr, Prefix);
      expect(yield* projected.select({ id, masked }).orderBy(asc(id))).toEqual([
        { id: 1, masked: ipv4 },
        { id: 2, masked: prefixFromString("192.0.2.0/25") },
        { id: 3, masked: ipv6 },
        { id: 4, masked: null },
      ]);

      const nestedNetworks = {
        matching: jsonObject(equalAddress),
        networks: multiset(projected.orderBy(asc(id))),
      };

      expect(yield* table.select(nestedNetworks).findOne()).toEqual({
        matching: first,
        networks: [
          first,
          second,
          third,
          { ...omitted, prefix: decodedDefault.prefix },
        ],
      });

      const changed = { ...second, prefix: prefixFromString("192.0.2.0/25") };
      expect(
        yield* update(networks)
          .set({ prefix: changed.prefix })
          .where(eq(networks.c.id, 2))
          .returning()
      ).toEqual([new NetworkEntry(changed)]);
    })
  )
);

testDatabase(
  "MySQL 8.4 stores unsigned values, sorts enums and executes an UNSIGNED cast",
  mysql8Layer,
  Effect.scoped(
    Effect.gen(function* mysqlUnsigned() {
      const sql = yield* SqlClient.SqlClient;

      const unsigned = defineSqlType({
        mysql: { name: "bigint unsigned", castTarget: sql`UNSIGNED` },
      });

      const text = defineSqlType({
        mysql: { name: "char", castTarget: sql`CHAR` },
      });

      const status = defineSqlType({
        mysql: { name: "enum", ddl: "enum('queued', 'complete')" },
      });

      const jobs = Table.fromSchema(
        "eqb_native_mysql_types",
        Schema.Struct({
          amount: Schema.Int,
          status: Schema.Literals(["queued", "complete"]),
        }),
        {
          columns: {
            amount: { nativeType: unsigned },
            status: { nativeType: status },
          },
        }
      );

      yield* Effect.acquireRelease(createTable(jobs), () =>
        dropTable(jobs).pipe(Effect.orDie)
      );

      const queued = { amount: 3, status: "queued" } as const;
      const complete = { amount: 1, status: "complete" } as const;
      yield* insertInto(jobs).values([complete, queued]);

      expect(
        yield* sql`
        SELECT column_name AS name, column_type AS type
        FROM information_schema.columns
        WHERE table_schema = DATABASE() AND table_name = 'eqb_native_mysql_types'
        ORDER BY column_name
      `
      ).toEqual([
        { name: "amount", type: "bigint unsigned" },
        { name: "status", type: "enum('queued','complete')" },
      ]);
      expect(yield* from(jobs).orderBy(asc(jobs.c.status))).toEqual([
        queued,
        complete,
      ]);

      const max = cast(
        cast("-1", unsigned, Schema.BigInt),
        text,
        Schema.String
      );

      const query = select({ ordinary: cast("42", unsigned, Schema.Int), max });

      expect(yield* query).toEqual([
        { ordinary: 42, max: "18446744073709551615" },
      ]);
    })
  )
);

testDatabase(
  "keeps MySQL native read inputs stable across result projection",
  mysql8Layer,
  Effect.gen(function* testMySqlReadInputs() {
    const sql = yield* SqlClient.SqlClient;

    const type = defineSqlType({
      mysql: {
        name: "char",
        castTarget: sql`CHAR`,
        read: (column) => sql`COALESCE(${column}, 'unexpected')`,
      },
    });

    const entries = Table.fromSchema(
      "native_read_inputs",
      Schema.Struct({ id: Schema.Int })
    );

    yield* sql`CREATE TEMPORARY TABLE native_read_inputs (id INT PRIMARY KEY)`;
    yield* sql`INSERT INTO native_read_inputs VALUES (1), (2), (3), (4), (5), (6), (7), (8)`;

    const value = sql`IF(RAND(1) < 0.5, 'value', NULL)`;

    const expected = yield* sql<{
      value: string | null;
    }>`SELECT ${value} AS value FROM native_read_inputs ORDER BY id`;

    const query = from(entries)
      .select({ value: cast(value, type, Schema.String) })
      .orderBy(entries.c.id);

    expect(yield* query).toEqual(expected);
  })
);

testDatabase(
  "PostgreSQL preserves numeric modifiers and schema-qualified domains and enum arrays",
  postgresLayer,
  Effect.scoped(
    Effect.gen(function* postgresTypeDeclarations() {
      const sql = yield* SqlClient.SqlClient;

      yield* Effect.acquireRelease(sql`CREATE SCHEMA "eqb Native DDL"`, () =>
        sql`DROP SCHEMA "eqb Native DDL" CASCADE`.pipe(Effect.orDie)
      );
      yield* sql`CREATE DOMAIN "eqb Native DDL"."Positive Amount" AS int4 CHECK (VALUE > 0)`;
      yield* sql`CREATE TYPE "eqb Native DDL"."Job Status" AS ENUM ('queued', 'complete')`;

      const total = defineSqlType({
        pg: { name: "numeric", modifiers: [12, 2] },
      });

      const amount = defineSqlType({
        pg: { name: ["eqb Native DDL", "Positive Amount"] },
      });

      const statuses = defineSqlType({
        pg: { name: ["eqb Native DDL", "Job Status"], array: true },
      });

      const table = Table.fromSchema(
        { schema: "eqb Native DDL", name: "jobs" },
        Schema.Struct({
          amount: Schema.Int,
          statuses: Schema.Array(Schema.Literals(["queued", "complete"])),
          total: Schema.String,
        }),
        {
          columns: {
            amount: { nativeType: amount },
            statuses: { nativeType: statuses },
            total: { nativeType: total },
          },
        }
      );

      yield* createTable(table);
      expect(
        yield* sql`
          SELECT attname AS name, format_type(atttypid, atttypmod) AS type
          FROM pg_attribute
          WHERE attrelid = '"eqb Native DDL".jobs'::regclass AND attnum > 0
          ORDER BY attname
        `
      ).toEqual([
        { name: "amount", type: '"eqb Native DDL"."Positive Amount"' },
        { name: "statuses", type: '"eqb Native DDL"."Job Status"[]' },
        { name: "total", type: "numeric(12,2)" },
      ]);
    })
  )
);

testDatabase(
  "uses PostgreSQL JSONB helpers with a native JSONB column",
  postgresLayer,
  Effect.gen(function* testNativeJsonb() {
    const sql = yield* SqlClient.SqlClient;

    const type = defineSqlType({
      pg: {
        name: "jsonb",
        operators: { "->": ["text"], "->>": ["text"], "?": ["text"], "@>": [] },
      },
    });

    const entries = Table.fromSchema(
      "native_jsonb_helpers",
      Schema.Struct({ data: Schema.Json }),
      { columns: { data: { nativeType: type } } }
    );

    yield* sql`CREATE TEMP TABLE native_jsonb_helpers (data jsonb)`;
    yield* sql`INSERT INTO native_jsonb_helpers VALUES ('{"name": "sample", "count": 2}')`;
    const { data } = entries.c;

    const results = yield* Effect.result(
      Effect.suspend(() =>
        from(entries).select({
          contains: jsonbContains(data, { count: 2 }),
          count: jsonbGet(data, "count", Schema.Int),
          key: jsonbHasKey(data, "name"),
          name: jsonbText(data, "name"),
        })
      )
    );

    expect(results).toEqual(
      Result.succeed([{ contains: true, count: 2, key: true, name: "sample" }])
    );
  })
);

testDatabase(
  "reads computed native values returned by MariaDB INSERT",
  mariadbLayer,
  Effect.gen(function* testMariaDbReaders() {
    const sql = yield* SqlClient.SqlClient;

    const type = defineSqlType({
      mysql: {
        name: "char",
        castTarget: sql`CHAR`,
        read: (column) =>
          sql`COALESCE(CONCAT(UPPER(${column}), '!'), 'unexpected')`,
      },
    });

    const entries = Table.fromSchema(
      "native_return",
      Schema.Struct({ value: Schema.NullOr(Schema.String) })
    );

    yield* sql`CREATE TEMPORARY TABLE native_return (value TEXT)`;

    const results = yield* Effect.result(
      mariadb
        .insertInto(entries)
        .values([{ value: "a" }, { value: null }])
        .returning({ value: cast(entries.c.value, type, Schema.String) })
    );

    expect(results).toEqual(Result.succeed([{ value: "A!" }, { value: null }]));
  })
);
