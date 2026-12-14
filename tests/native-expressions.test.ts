import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";
import { Statement } from "effect/sql";

import {
  alias,
  bind,
  cast,
  defineSqlType,
  eq,
  from,
  neq,
  select,
  sqlOperator,
  Table,
  withCte,
} from "../src/index.ts";
import type { Column, DerivedSource } from "../src/index.ts";
import type { TableSource } from "../src/table.ts";

const addresses = Table.fromSchema(
  "addresses",
  Schema.Struct({
    address: Schema.String,
    label: Schema.String,
    prefix: Schema.String,
  }),
  {
    columns: {
      address: {
        nativeType: defineSqlType({
          pg: {
            name: "inet",
            operators: {
              "=": ["cidr"],
              "<<": ["cidr"],
              "&&": ["cidr"],
              "--": ["cidr"],
            },
          },
        }),
      },
      prefix: { nativeType: defineSqlType({ pg: { name: "cidr" } }) },
    },
  }
);

test("rejects the missing native dialect even with a projection excluding the column", () => {
  const query = from<TableSource>(addresses).select({
    label: addresses.c.label,
  });

  const compile = () => query.compile("sqlite");

  expect(query.compile("pg").params).toEqual([]);
  expect(compile).toThrow("addresses.address");
});

test("checks native comparison on aliased, subquery and CTE columns", () => {
  const aliased = alias(addresses, "aliased");

  const inner = from(aliased).select({
    address: aliased.c.address,
    label: aliased.c.label,
    prefix: aliased.c.prefix,
  });

  const derived = alias(inner.as("inner"), "derived");
  const query = from(derived).where(eq(derived.c.address, derived.c.prefix));

  const cte = withCte("addresses_cte", inner)
    .from(({ addresses_cte }) => addresses_cte)
    .where(({ addresses_cte }) =>
      sqlOperator(
        "<<",
        addresses_cte.c.address,
        addresses_cte.c.prefix,
        Schema.Boolean
      )
    );

  expect(query.compile("pg").sql).toContain(
    '("derived"."__eqb_0" = "derived"."__eqb_2")'
  );
  expect(cte.compile("pg").sql).toContain(
    '("addresses_cte"."__eqb_0" << "addresses_cte"."__eqb_2")'
  );

  const runtimeQuery = from<DerivedSource>(derived);

  const compareText = eq<Column, Column>(derived.c.address, derived.c.label);

  expect(() => runtimeQuery.where(compareText).compile("pg")).toThrow(
    "Operator = for these native SQL operands"
  );

  const rawValue = eq<Column, string>(derived.c.address, "192.0.2.1");

  expect(() => runtimeQuery.where(rawValue).compile("pg")).toThrow(
    "Operator = for these native SQL operands"
  );

  const undeclared = neq<Column, Column>(derived.c.address, derived.c.address);

  expect(() => runtimeQuery.where(undeclared).compile("pg")).toThrow(
    "Operator <> for these native SQL operands"
  );
});

test("rejects a declared SQL operator that starts a line comment", () => {
  const query = from(addresses).where(
    sqlOperator("--", addresses.c.address, addresses.c.prefix, Schema.Boolean)
  );

  expect(() => query.compile("pg")).toThrow("Invalid SQL operator: --");
});

test("casts bind operands and targets in lexical order", () => {
  const unsigned = defineSqlType({
    mysql: {
      name: "BIGINT UNSIGNED",
      castTarget: Statement.fragment([Statement.literal("UNSIGNED")]),
    },
  });

  const query = select({ value: cast("42", unsigned, Schema.Int) });

  expect(query.compile("mysql")).toEqual({
    params: ["42"],
    sql: "SELECT CAST(? AS UNSIGNED) AS `__eqb_0`",
  });

  const declared = defineSqlType({
    pg: {
      name: "varchar",
      castTarget: Statement.fragment([
        Statement.literal("varchar("),
        Statement.parameter(5),
        Statement.literal(")"),
      ]),
    },
  });

  const ascending = select({
    a: cast("first", declared, Schema.String),
    b: cast(cast("nested", declared, Schema.String), declared, Schema.String),
  });

  expect(ascending.compile("pg")).toEqual({
    params: ["first", 5, "nested", 5, 5],
    sql: 'SELECT CAST($1 AS varchar($2)) AS "__eqb_0", CAST(CAST($3 AS varchar($4)) AS varchar($5)) AS "__eqb_1"',
  });
});

test("applies Schema encoding and the native binding hook once before compilation", () => {
  const seen: string[] = [];

  const metric = Table.fromSchema(
    "metric",
    Schema.Struct({ value: Schema.NullOr(Schema.NumberFromString) }),
    {
      columns: {
        value: {
          nativeType: defineSqlType({
            pg: {
              name: "numeric",
              castTarget: Statement.fragment([Statement.literal("numeric")]),
              operators: { "=": [] },
              bind(value: string) {
                seen.push(value);

                return `0${value}`;
              },
            },
          }),
        },
      },
    }
  );

  const parameter = Effect.runSync(bind(metric.c.value, 42, "pg"));
  const nullParameter = Effect.runSync(bind(metric.c.value, null, "pg"));
  const query = from(metric).where(eq(metric.c.value, parameter));

  expect(seen).toEqual(["42"]);
  expect(query.compile("pg").params).toEqual(["042"]);
  expect(query.compile("pg").sql).toContain(
    '"metric"."value" = CAST($1 AS numeric)'
  );
  expect(select({ value: nullParameter }).compile("pg").params).toEqual([null]);
  expect(seen).toEqual(["42"]);
});
