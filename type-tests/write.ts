import {
  $notNull,
  add,
  alias,
  deleteFrom,
  eq,
  from,
  insertInto,
  raw,
  Table,
  update,
  withCte,
} from "@pekochan069/effect-query-builder";
import * as mysql from "@pekochan069/effect-query-builder/mysql";
import * as pg from "@pekochan069/effect-query-builder/pg";
import * as sqlite from "@pekochan069/effect-query-builder/sqlite";
import { Schema } from "effect";
import type { Effect, Types } from "effect";
import { Model } from "effect/schema";
import { Statement } from "effect/sql";
import type { SqlClient } from "effect/sql";

const UserId = Schema.Int.pipe(Schema.brand("UserId"));

const accounts = Table.fromSchema(
  "accounts",
  Schema.Struct({ id: UserId, label: Schema.String, count: Schema.Int })
);

const shadow = Table.fromSchema(
  "shadow",
  Schema.Struct({ id: UserId, label: Schema.String, count: Schema.Int })
);

class Account extends Model.Class<Account>("Account")({
  id: UserId,
  label: Schema.String,
  count: Schema.Int,
}) {
  describe() {
    return this.label;
  }
}

const modelAccount = Table.fromModel("model_account", Account);

export const modelCopy = insertInto(accounts).fromSelect(from(modelAccount));

export const derivedModelCopy = insertInto(accounts).fromSelect(
  from(alias(from(modelAccount).as("derived_account"), "aliased_account"))
);

const optionalCounts = Table.fromSchema(
  "optional_counts",
  Schema.Struct({ id: UserId, label: Schema.String, count: Schema.Int }),
  { columns: { count: { default: "0" } } }
);

const nullableSource = Table.fromSchema(
  "nullable",
  Schema.Struct({
    id: UserId,
    label: Schema.NullOr(Schema.String),
    count: Schema.Int,
  })
);

const item = { id: UserId.make(1), label: "name", count: 1 };
const rows = [item, { ...item, id: UserId.make(2) }].map((row) => row);
const scoped = alias(accounts, "scope");
const pgOnly = pg.ilike(accounts.c.label, "name%");
const portableCopy = insertInto(accounts).fromSelect(from(shadow)).returning();
const nullableCopy = from(nullableSource);

const incompatibleCopy = from(shadow).select({
  ...shadow.c,
  label: shadow.c.count,
});

const incompleteCopy = from(shadow).select({ count: shadow.c.count });

const nestedCopy = from(shadow).select({ ...shadow.c, nested: shadow });
const derivedNestedCopy = from(nestedCopy.as("derived_nested"));

const numberFromText = raw(
  Schema.NumberFromString,
  Statement.fragment([Statement.literal("'42'")])
);

const textAsCountCopy = from(shadow).select({
  ...shadow.c,
  count: numberFromText,
});

const pgCopy = pg.from(shadow);

export const textWrite = update(accounts).set({ label: numberFromText });

const sqliteCopiedWithDefault = sqlite
  .insertInto(optionalCounts)
  .fromSelect(from(shadow).select({ label: shadow.c.label, id: shadow.c.id }));

const bulkReturned = insertInto(accounts).values(rows).returning();

const updated = update(scoped)
  .set({ count: add(scoped.c.count, 1) })
  .where((table) => eq(table.c.id, 1))
  .returning({ label: scoped.c.label });

const mariaInserted = mysql.mariadb
  .insertInto(accounts)
  .values(item)
  .returning();

const mariaDeleted = mysql.mariadb
  .deleteFrom(scoped)
  .returning({ count: scoped.c.count });

const pgFiltered = deleteFrom(accounts).where(pgOnly).returning();

type Verify<Condition extends true> = Condition;

const copyAccounts = insertInto(accounts);

const assertedOuter = from(shadow)
  .leftJoin(scoped, eq(shadow.c.id, scoped.c.id))
  .select({ ...shadow.c, id: $notNull(scoped.c.id) });

const assertedDerived = from(assertedOuter.as("derived"));

const assertedCte = withCte("source", assertedOuter).from(
  ({ source }) => source
);

export type RejectAssertedOuter = Verify<
  Types.Equals<
    Parameters<typeof copyAccounts.fromSelect<typeof assertedOuter>>[0],
    never
  >
>;

export type RejectAssertedDerived = Verify<
  Types.Equals<
    Parameters<typeof copyAccounts.fromSelect<typeof assertedDerived>>[0],
    never
  >
>;

export type RejectAssertedCte = Verify<
  Types.Equals<
    Parameters<typeof copyAccounts.fromSelect<typeof assertedCte>>[0],
    never
  >
>;

type HasReturning<Q> = "returning" extends keyof Q ? true : false;

const mysqlInsert = mysql.insertInto(accounts).values(item);
const mysqlUpdate = mysql.update(accounts).set({ label: "name" });
const mysqlDelete = mysql.deleteFrom(accounts);
const mariaUpdate = mysql.mariadb.update(accounts).set({ label: "name" });

export type NoMysqlInsertReturning = Verify<
  Types.Equals<HasReturning<typeof mysqlInsert>, false>
>;

export type NoMysqlUpdateReturning = Verify<
  Types.Equals<HasReturning<typeof mysqlUpdate>, false>
>;

export type NoMysqlDeleteReturning = Verify<
  Types.Equals<HasReturning<typeof mysqlDelete>, false>
>;

export type NoMariaUpdateReturning = Verify<
  Types.Equals<HasReturning<typeof mariaUpdate>, false>
>;

export type Services = Verify<
  Types.Equals<Effect.Services<typeof updated>, SqlClient.SqlClient>
>;

export type CompileServices = Verify<
  Types.Equals<Effect.Services<ReturnType<typeof bulkReturned.compile>>, never>
>;

export type Selected = Verify<
  Types.Equals<
    Effect.Success<typeof updated>,
    readonly { readonly label: string }[]
  >
>;

export type PortableCopy = Verify<
  Types.Equals<
    Effect.Success<typeof portableCopy>,
    Effect.Success<typeof bulkReturned>
  >
>;

export type SqliteCopyWithDefault = Verify<
  Types.Equals<Parameters<typeof sqliteCopiedWithDefault.compile>[0], "sqlite">
>;

export type MariaInsert = Verify<
  Types.Equals<
    Effect.Success<typeof mariaInserted>,
    Effect.Success<typeof portableCopy>
  >
>;

export type MariaReturningUsesMysqlDialect = Verify<
  Types.Equals<Parameters<typeof mariaInserted.compile>[0], "mysql">
>;

export type MariaDelete = Verify<
  Types.Equals<
    Effect.Success<typeof mariaDeleted>,
    readonly { readonly count: number }[]
  >
>;

export type PgFiltered = Verify<
  Types.Equals<Parameters<typeof pgFiltered.compile>[0], "pg">
>;

const labelProjection = { label: accounts.c.label };
const pgProjection = { matches: pgOnly };
const sqliteProjection = { jsonType: sqlite.jsonType(accounts.c.label) };
const foreignProjection = { foreignId: shadow.c.id };
const symbolProjection = { [Symbol("label")]: accounts.c.label };

const returningWithPgProjection = (
  projection: typeof labelProjection | typeof pgProjection
) => deleteFrom(accounts).returning(projection);

export type PgProjectionDialect = Verify<
  Types.Equals<
    Parameters<ReturnType<typeof returningWithPgProjection>["compile"]>[0],
    "pg"
  >
>;

export const rejectedReturningProjections = (
  foreign: typeof labelProjection | typeof foreignProjection,
  symbol: typeof labelProjection | typeof symbolProjection,
  mixedDialects: typeof pgProjection | typeof sqliteProjection
) => {
  // @ts-expect-error Every projection branch must reference only the write target.
  deleteFrom(accounts).returning(foreign);
  // @ts-expect-error A projection branch cannot use symbol keys.
  deleteFrom(accounts).returning(symbol);
  // @ts-expect-error Every projection branch must support a common dialect.
  deleteFrom(accounts).returning(mixedDialects);
};

export const checkConditionalInsertSelect = (flag: boolean) => {
  const required = { id: shadow.c.id, label: shadow.c.label };
  const count = { ...required, count: shadow.c.count };
  const extra = { ...required, extra: shadow.c.count };
  const textCount = { ...required, count: shadow.c.label };

  const withoutCount = from(shadow).select(required);
  const withCount = from(shadow).select(count);
  const withExtra = from(shadow).select(extra);
  const withTextCount = from(shadow).select(textCount);

  const insert = insertInto(optionalCounts);

  insert.fromSelect(flag ? withoutCount : withCount);
  // @ts-expect-error Every SELECT branch must project only destination columns.
  insert.fromSelect(flag ? withoutCount : withExtra);
  // @ts-expect-error Every SELECT branch must match its destination encodings.
  insert.fromSelect(flag ? withoutCount : withTextCount);
};

type RequiredInsertProjection = Pick<typeof shadow.c, "id" | "label">;

export const checkConditionalInsertProjection = (
  count:
    | RequiredInsertProjection
    | (RequiredInsertProjection & { count: typeof shadow.c.count }),
  extra:
    | RequiredInsertProjection
    | (RequiredInsertProjection & { extra: typeof shadow.c.count }),
  textCount:
    | RequiredInsertProjection
    | (RequiredInsertProjection & { count: typeof shadow.c.label }),
  outerCount:
    | RequiredInsertProjection
    | (RequiredInsertProjection & { count: typeof scoped.c.count })
) => {
  const insert = insertInto(optionalCounts);
  const countProjection = from(shadow).select<typeof count>(count);
  const extraProjection = from(shadow).select<typeof extra>(extra);
  const textCountProjection = from(shadow).select<typeof textCount>(textCount);

  const outerCountProjection = from(shadow)
    .leftJoin(scoped, eq(shadow.c.id, scoped.c.id))
    .select<typeof outerCount>(outerCount);

  insert.fromSelect(countProjection);
  // @ts-expect-error Every projection branch must project only destination columns.
  insert.fromSelect(extraProjection);
  // @ts-expect-error Every projection branch must match its destination encodings.
  insert.fromSelect(textCountProjection);
  // @ts-expect-error An outer-joined column is nullable when it is projected.
  insert.fromSelect(outerCountProjection);
  // @ts-expect-error A SELECT must project at least one column.
  insert.fromSelect(withCte("source", from(shadow)));
};

export const rejectedWrites = () => {
  // @ts-expect-error Branded inputs cannot be replaced by unbranded numbers.
  insertInto(accounts).values({ ...item, id: 2 });
  // @ts-expect-error A static empty tuple cannot produce an INSERT.
  insertInto(accounts).values([]);
  // @ts-expect-error An UPDATE expression must produce a value compatible with its target.
  update(accounts).set({ label: add(accounts.c.count, 1) });
  // @ts-expect-error An INSERT value cannot reference the target as a source.
  insertInto(accounts).values({ ...item, count: accounts.c.count });
  // @ts-expect-error An UPDATE cannot address columns outside the target scope.
  update(accounts).set({ count: shadow.c.count });
  // @ts-expect-error A DELETE predicate cannot address columns outside the target scope.
  deleteFrom(accounts).where(eq(shadow.c.id, 1));
  // @ts-expect-error A RETURNING expression cannot address columns outside the target scope.
  deleteFrom(accounts).returning({ id: shadow.c.id });
  // @ts-expect-error A MySQL write cannot use a PostgreSQL predicate.
  mysql.deleteFrom(accounts).where(pgOnly);
  // @ts-expect-error The SELECT and INSERT have incompatible dialects.
  mysql.insertInto(accounts).fromSelect(pgCopy);
  // @ts-expect-error SELECT must provide the required insert columns.
  insertInto(accounts).fromSelect(incompleteCopy);
  // @ts-expect-error SELECT has to contain only scalar projections.
  insertInto(accounts).fromSelect(nestedCopy);
  // @ts-expect-error A derived SELECT has to contain only scalar projections.
  insertInto(accounts).fromSelect(derivedNestedCopy);
  // @ts-expect-error SELECT cannot send a nullable value to a required non-nullable column.
  insertInto(accounts).fromSelect(nullableCopy);
  // @ts-expect-error SELECT cannot send values with incompatible encodings.
  insertInto(accounts).fromSelect(incompatibleCopy);
  // @ts-expect-error SQL emits text even though the raw projection decodes to a number.
  insertInto(accounts).fromSelect(textAsCountCopy);
  // @ts-expect-error SQL emits text even though the raw expression decodes to a number.
  update(accounts).set({ count: numberFromText });
  insertInto(accounts)
    .values(item)
    .onConflictDoUpdate("id", ({ incoming }) => {
      const count = incoming("count");
      // @ts-expect-error An incoming column belongs to its own write target.
      insertInto(shadow).values(item).onConflictDoUpdate("id", { count });

      return { count };
    });
};

const direct = from(shadow).select({ ...shadow.c, id: $notNull(shadow.c.id) });
const unionOuter = direct.unionAll(assertedOuter);
const unionDerived = from(direct.union(unionOuter).as("combined"));

const unionCte = withCte("combined", unionOuter).from(
  ({ combined }) => combined
);

const unionEncoded = from(shadow)
  .select({ ...shadow.c, label: $notNull(shadow.c.label) })
  .union(
    from(nullableSource).select({
      ...nullableSource.c,
      label: $notNull(nullableSource.c.label),
    })
  );

export type RejectUnionOuter = Verify<
  Types.Equals<
    Parameters<typeof copyAccounts.fromSelect<typeof unionOuter>>[0],
    never
  >
>;

export type RejectUnionDerived = Verify<
  Types.Equals<
    Parameters<typeof copyAccounts.fromSelect<typeof unionDerived>>[0],
    never
  >
>;

export type RejectUnionCte = Verify<
  Types.Equals<
    Parameters<typeof copyAccounts.fromSelect<typeof unionCte>>[0],
    never
  >
>;

export type RejectUnionEncoded = Verify<
  Types.Equals<
    Parameters<typeof copyAccounts.fromSelect<typeof unionEncoded>>[0],
    never
  >
>;

const assertedCount = $notNull(scoped.c.count);

declare const conditionalCount:
  | RequiredInsertProjection
  | (RequiredInsertProjection & { count: typeof assertedCount });

const optionalOuter = from(shadow)
  .leftJoin(scoped, eq(shadow.c.id, scoped.c.id))
  .select(conditionalCount);

const copyOptional = insertInto(optionalCounts);

export type RejectOptionalOuter = Verify<
  Types.Equals<
    Parameters<typeof copyOptional.fromSelect<typeof optionalOuter>>[0],
    never
  >
>;
