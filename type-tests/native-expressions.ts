import {
  $notNull,
  alias,
  bind,
  cast,
  defineSqlType,
  eq,
  from,
  inArray,
  isNull,
  notInArray,
  select,
  sqlOperator,
  Table,
  withCte,
} from "@pekochan069/effect-query-builder";
import type { like } from "@pekochan069/effect-query-builder";
import type * as sqlite from "@pekochan069/effect-query-builder/sqlite";
import { Schema } from "effect";
import type { Types } from "effect";
import { Statement } from "effect/sql";

const inet = defineSqlType({
  pg: { name: "inet", operators: { "=": ["cidr"], "<<": ["cidr"] } },
});

const cidr = defineSqlType({ pg: { name: "cidr" } });

const hosts = Table.fromSchema(
  "hosts",
  Schema.Struct({
    address: Schema.String,
    label: Schema.String,
    prefix: Schema.String,
  }),
  { columns: { address: { nativeType: inet }, prefix: { nativeType: cidr } } }
);

const source = alias(hosts, "source");

const inner = from(source).select({
  address: source.c.address,
  label: source.c.label,
  prefix: source.c.prefix,
});

const derived = alias(inner.as("inner"), "derived");
const compatible = from(derived).where(eq(derived.c.address, derived.c.prefix));

const cte = withCte("host_cte", inner)
  .from(({ host_cte }) => host_cte)
  .where(({ host_cte }) =>
    sqlOperator("<<", host_cte.c.address, host_cte.c.prefix, Schema.Boolean)
  );

export const bound = bind(derived.c.address, "192.0.2.1", "pg");

const fallback = Table.fromSchema(
  "fallback",
  Schema.Struct({ address: Schema.String }),
  { columns: { address: { nativeType: inet, sqlType: { sqlite: "TEXT" } } } }
);

const fallbackQuery = from(fallback).where(eq(fallback.c.address, "192.0.2.1"));

const literal = (text: string) => Statement.fragment([Statement.literal(text)]);

const numeric = defineSqlType({
  pg: { name: "integer", castTarget: literal("integer") },
  sqlite: { name: "integer", castTarget: literal("integer") },
  mysql: { name: "signed", castTarget: literal("signed") },
});

const castValue = cast("1", numeric, Schema.Int);
const portableCast = select({ value: castValue });
const base = Table.fromSchema("base", Schema.Struct({ id: Schema.Int }));
const included = inArray<typeof base.c.id, number>(base.c.id, [1]);
const excluded = notInArray<typeof base.c.id, number>(base.c.id, [2]);
export const legacyMembership = from(base).where(included).where(excluded);
const castPredicate = from(base).where(isNull(castValue));
const castSource = from(portableCast.as("casted"));

const absentPg = defineSqlType({
  pg: undefined,
  sqlite: { name: "INTEGER", operators: { "+": [] } },
});

const local = Table.fromSchema("local", Schema.Struct({ id: Schema.Int }), {
  columns: { id: { nativeType: absentPg, sqlType: { pg: "INTEGER" } } },
});

const absentSqlite = defineSqlType({
  pg: { name: "INTEGER" },
  sqlite: undefined,
});

declare function encode(value: number): number;
declare function encode(value: string): string;

const overloadedBinding = defineSqlType({
  sqlite: { ...numeric.sqlite, bind: encode },
});

export const overloadedTable = Table.fromSchema(
  "overloaded",
  Schema.Struct({ id: Schema.Int }),
  { columns: { id: { nativeType: overloadedBinding } } }
);

const overloaded = select({
  integer: cast("1", overloadedBinding, Schema.Int),
}).as("overloaded");

export const boundOverload = bind(overloaded.c.integer, 1, "sqlite");

const textBinding = defineSqlType({
  pg: { ...numeric.pg, operators: { "+": [] } },
  sqlite: {
    ...numeric.sqlite,
    operators: { "+": [] },
    bind: (value: string) => value.trim(),
  },
});

declare const optionalBinding: {
  sqlite: typeof textBinding.sqlite | typeof numeric.sqlite;
};

const uncertain = select({
  integer: cast("1", optionalBinding, Schema.Int),
}).as("uncertain");

const integer = cast("1", textBinding, Schema.Int);

const results = select({
  integer,
  encodedText: cast("1", textBinding, Schema.NumberFromString),
  sum: sqlOperator("+", integer, integer, Schema.Int, textBinding),
}).as("results");

export const boundInteger = bind(results.c.integer, 1, "pg");
export const boundText = bind(results.c.encodedText, 1, "sqlite");

type Check<T extends true> = T;

export type NativeExpressionChecks = [
  Check<
    Types.Equals<Parameters<typeof bind<typeof uncertain.c.integer>>[2], never>
  >,
  Check<
    Types.Equals<Parameters<typeof bind<typeof results.c.integer>>[2], "pg">
  >,
  Check<Types.Equals<Parameters<typeof bind<typeof results.c.sum>>[2], "pg">>,
  Check<Types.Equals<Parameters<typeof bind<typeof local.c.id>>[2], "sqlite">>,
  Check<
    Types.Equals<
      Parameters<
        typeof sqlOperator<
          "+",
          typeof local.c.id,
          typeof local.c.id,
          typeof Schema.Int,
          typeof absentSqlite
        >
      >[2],
      never
    >
  >,
  Check<Types.Equals<Parameters<typeof compatible.compile>[0], "pg">>,
  Check<Types.Equals<Parameters<typeof cte.compile>[0], "pg">>,
  Check<Types.Equals<Parameters<typeof sqlite.from<typeof source>>[0], never>>,
  Check<
    Types.Equals<
      Parameters<
        typeof eq<typeof derived.c.address, typeof derived.c.label>
      >[1],
      never
    >
  >,
  Check<
    Types.Equals<
      Parameters<typeof eq<typeof derived.c.address, string>>[1],
      never
    >
  >,
  Check<
    Types.Equals<
      Parameters<typeof like<typeof derived.c.address, string>>[1],
      never
    >
  >,
  Check<
    Types.Equals<
      Parameters<
        typeof sqlOperator<
          "&&",
          typeof derived.c.address,
          typeof derived.c.prefix,
          typeof Schema.Boolean
        >
      >[2],
      never
    >
  >,
  Check<
    Types.Equals<
      Parameters<typeof bind<typeof derived.c.address, "pg">>[1],
      string
    >
  >,
  Check<Types.Equals<Parameters<typeof fallbackQuery.compile>[0], "sqlite">>,
  Check<Types.Equals<Parameters<typeof portableCast.toFragment>["length"], 1>>,
  Check<Types.Equals<Parameters<typeof castPredicate.toFragment>["length"], 1>>,
  Check<Types.Equals<Parameters<typeof castSource.toFragment>["length"], 1>>,
];

const requiredAddress = $notNull(source.c.address);
const requiredHosts = from(source).select({ address: requiredAddress });
const requiredDerived = requiredHosts.as("required");

export type RequiredNativeColumn = [
  Check<Types.Equals<typeof requiredDerived.c.address.nativeType, typeof inet>>,
  Check<Types.Equals<Parameters<typeof requiredHosts.compile>[0], "pg">>,
  Check<
    Types.Equals<
      Parameters<typeof eq<typeof requiredAddress, typeof source.c.label>>[1],
      never
    >
  >,
  Check<
    Types.Equals<
      Parameters<typeof eq<typeof requiredAddress, typeof source.c.prefix>>[1],
      typeof source.c.prefix
    >
  >,
];
