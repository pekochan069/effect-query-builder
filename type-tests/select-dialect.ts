import type { LockState, SelectQuery } from "@pekochan069/effect-query-builder";
import {
  alias,
  and,
  desc,
  eq,
  from,
  select,
  Table,
} from "@pekochan069/effect-query-builder";
import * as mysql from "@pekochan069/effect-query-builder/mysql";
import * as pg from "@pekochan069/effect-query-builder/pg";
import * as sqlite from "@pekochan069/effect-query-builder/sqlite";
import { Schema, SchemaTransformation } from "effect";
import type { Effect, Types } from "effect";
import type { SqlClient, Statement } from "effect/sql";

const documents = Table.fromSchema(
  "documents",
  Schema.Struct({
    id: Schema.Int,
    name: Schema.String,
    payload: Schema.String,
  })
);

const folders = Table.fromSchema("folders", Schema.Struct({ id: Schema.Int }));

const pgPredicate = pg.ilike(documents.c.name, "d%");
const sqlitePredicate = eq(sqlite.jsonType(documents.c.payload), "object");

const inferService = <
  Query extends Effect.Effect<unknown, unknown, SqlClient.SqlClient>,
>(
  query: Query
) => query;

export const pgQuery = inferService(from(documents).where(pgPredicate));
export const mysqlQuery = inferService(mysql.from(documents).forUpdate());

const aliasedPgSource = alias(pgQuery.as("pg_documents"), "aliased_documents");
const pgAliasQuery = from(aliasedPgSource);
const mysqlFromPgAlias = mysql.from<typeof aliasedPgSource>;

type Check<T extends true> = T;

export type AliasPreservesPostgresDialect = Check<
  Types.Equals<Parameters<typeof pgAliasQuery.compile>[0], "pg">
>;

export type RejectsPostgresAliasInMysql = Check<
  typeof aliasedPgSource extends Parameters<typeof mysqlFromPgAlias>[0]
    ? false
    : true
>;

export const sqliteQuery = inferService(
  sqlite.from(documents).where(sqlitePredicate)
);

export const checkDialectTypes = () => {
  // @ts-expect-error MySQL queries do not accept PostgreSQL expressions.
  mysql.from(documents).where(pgPredicate);
  // @ts-expect-error PostgreSQL queries do not accept SQLite ordering expressions.
  pg.from(documents).orderBy(desc(sqlite.jsonType(documents.c.payload)));
  // @ts-expect-error A predicate cannot combine PostgreSQL and SQLite expressions.
  and(pgPredicate, sqlitePredicate);
  // @ts-expect-error A projection cannot combine PostgreSQL and SQLite expressions.
  select({ left: pgPredicate, right: sqlitePredicate });
  // @ts-expect-error A join cannot combine PostgreSQL and SQLite expressions.
  sqlite.from(documents).innerJoin(folders, pgPredicate);
  // @ts-expect-error MySQL does not support FULL OUTER JOIN.
  mysql.from(documents).fullJoin(folders, eq(documents.c.id, folders.c.id));
  // @ts-expect-error CTEs must be compatible with the outer dialect.
  mysql.withCte("pg_documents", pgQuery);
  // @ts-expect-error Set operands must have a common dialect.
  pgQuery.unionAll(mysqlQuery);
  // @ts-expect-error SQLite does not support FOR UPDATE.
  sqlite.from(documents).forUpdate();
  // @ts-expect-error FROM cannot introduce an incompatible source.
  mysql.from(pgQuery.as("pg_documents"));
  // @ts-expect-error A PostgreSQL expression narrows a portable SELECT to PostgreSQL.
  pgQuery.compile("mysql");
};

const takeFragment = (fragment: Statement.Fragment) => fragment;

export const checkFragmentDialect = () => {
  const portable = from(documents);
  const scoped = pg.from(documents);
  const joined = portable.fullJoin(folders, eq(documents.c.id, folders.c.id));
  const distinct = portable.distinctOn(documents.c.id);
  const locked = portable.forUpdate();

  const projected = portable.select({
    label: pg.jsonbText(documents.c.payload, "label"),
  });

  takeFragment(portable);
  takeFragment(portable.toFragment());
  takeFragment(portable.toFragment("sqlite"));
  takeFragment(scoped.toFragment("pg"));
  pgQuery.toFragment("pg");
  joined.toFragment("sqlite");
  distinct.toFragment("pg");
  locked.toFragment("mysql");
  projected.toFragment("pg");

  // @ts-expect-error A scoped SELECT is not a dialect-independent fragment.
  takeFragment(scoped);
  // @ts-expect-error A predicate can narrow dialect compatibility.
  takeFragment(pgQuery);
  // @ts-expect-error FULL OUTER JOIN narrows dialect compatibility.
  takeFragment(joined);
  // @ts-expect-error DISTINCT ON narrows dialect compatibility.
  takeFragment(distinct);
  // @ts-expect-error FOR UPDATE narrows dialect compatibility.
  takeFragment(locked);
  // @ts-expect-error A projection alone can narrow dialect compatibility.
  takeFragment(projected);

  // @ts-expect-error Scoped queries require an explicit dialect.
  scoped.toFragment();
  // @ts-expect-error Predicates that narrow the dialect require an explicit dialect.
  pgQuery.toFragment();
  // @ts-expect-error FULL OUTER JOIN requires an explicit dialect.
  joined.toFragment();
  // @ts-expect-error DISTINCT ON requires an explicit dialect.
  distinct.toFragment();
  // @ts-expect-error FOR UPDATE requires an explicit dialect.
  locked.toFragment();
  // @ts-expect-error Dialect-specific projections require an explicit dialect.
  projected.toFragment();
  // @ts-expect-error The requested dialect must support the projection.
  projected.toFragment("sqlite");
};

const jsonRows = Table.fromSchema(
  "json_rows",
  Schema.Struct({
    integer: Schema.NullOr(Schema.Int),
    payload: Schema.Json,
    text: Schema.NullOr(Schema.String),
  })
);

const jsonbInteger = pg.jsonbGet(jsonRows.c.payload, "number", Schema.Int);

const sqliteInteger = sqlite.jsonExtract(
  documents.c.payload,
  "$.number",
  Schema.NumberFromString
);

const unknownEncoding = Schema.Unknown.pipe(
  Schema.decodeTo(
    Schema.Int,
    SchemaTransformation.transform<number, unknown>({
      decode: Number,
      encode: (value) => value,
    })
  )
);

const sqliteUnknown = sqlite.jsonExtract(
  jsonRows.c.payload,
  "$.number",
  unknownEncoding
);

export const jsonbDecodedResult = pg
  .from(jsonRows)
  .select({ value: jsonbInteger });

export const jsonbAssignment = pg
  .update(jsonRows)
  .set({ payload: jsonbInteger });

export const sqliteTextCopy = sqlite
  .insertInto(
    Table.fromSchema(
      "text_copy",
      Schema.Struct({ value: Schema.NullOr(Schema.String) })
    )
  )
  .fromSelect(sqlite.from(documents).select({ value: sqliteInteger }));

const integerCopy = Table.fromSchema(
  "integer_copy",
  Schema.Struct({ value: Schema.NullOr(Schema.Int) })
);

export const rejectIncorrectJsonStorage = () => {
  // @ts-expect-error PostgreSQL JSONB extraction returns JSONB to the database.
  pg.update(jsonRows).set({ integer: jsonbInteger });
  sqlite.insertInto(integerCopy).fromSelect(
    // @ts-expect-error SQLite yields text before the extraction decoder runs.
    sqlite.from(documents).select({ value: sqliteInteger })
  );
  // @ts-expect-error Unknown input to a decoder does not guarantee integer SQL storage.
  sqlite.update(jsonRows).set({ integer: sqliteUnknown });
};

export const checkConditionalDialectTypes = (flag: boolean) => {
  const portable = from(documents);
  const operand = flag ? pgQuery : mysqlQuery;
  const source = flag ? pgQuery.as("source") : mysqlQuery.as("source");

  const projection:
    | { matched: typeof pgPredicate }
    | {
        isObject: typeof sqlitePredicate;
      } = flag ? { matched: pgPredicate } : { isObject: sqlitePredicate };

  // @ts-expect-error A conditional SELECT source must work on PostgreSQL in both branches.
  pg.from(source);
  // @ts-expect-error A conditional set operand must work on PostgreSQL in both branches.
  pgQuery.unionAll(operand);
  // @ts-expect-error A conditional CTE must work on PostgreSQL in both branches.
  pg.withCte("source", operand);
  // @ts-expect-error A conditional INSERT source must work on PostgreSQL in both branches.
  pg.insertInto(documents).fromSelect(operand);
  // @ts-expect-error Both alternative projection shapes need a common dialect.
  select(projection);
  // @ts-expect-error Either branch of a predicate must work on PostgreSQL.
  pg.from(documents).where(flag ? pgPredicate : sqlitePredicate);
  // @ts-expect-error Either branch of a predicate must work on PostgreSQL.
  pg.deleteFrom(documents).where(flag ? pgPredicate : sqlitePredicate);
  // @ts-expect-error Either branch of a RETURNING projection must work on PostgreSQL.
  pg.deleteFrom(documents).returning({
    value: flag ? pgPredicate : sqlitePredicate,
  });
  // @ts-expect-error Either branch of SET must work on PostgreSQL.
  pg.update(jsonRows).set({
    text: flag
      ? pg.jsonbText(jsonRows.c.payload, "v")
      : sqlite.jsonType(jsonRows.c.payload),
  });

  pg.withCte("source", flag ? pgQuery : portable);
  pg.from(flag ? pgQuery.as("source") : portable.as("source"));
};

const unlocked = from(documents);

const shared = unlocked
  .forShare()
  .where(eq(documents.c.id, 1))
  .select({ id: documents.c.id });

const nonblocking = shared
  .orderBy(documents.c.id)
  .limit(1)
  .skipLocked()
  .offset(1);

const sqliteOnly = sqlite.from(documents);

type AvailableLocks<Q> = {
  [K in keyof Q]-?: K extends "forShare" | "forUpdate" | "nowait" | "skipLocked"
    ? Q[K] extends () => void
      ? K
      : never
    : never;
}[keyof Q];

export type UnlockedMethods = Check<
  Types.Equals<AvailableLocks<typeof unlocked>, "forShare" | "forUpdate">
>;

export type LockedMethods = Check<
  Types.Equals<AvailableLocks<typeof shared>, "nowait" | "skipLocked">
>;

export type NonblockingMethods = Check<
  Types.Equals<AvailableLocks<typeof nonblocking>, never>
>;

export type SQLiteMethods = Check<
  Types.Equals<AvailableLocks<typeof sqliteOnly>, never>
>;

export type LockDialects = Check<
  Types.Equals<Parameters<typeof nonblocking.compile>[0], "pg" | "mysql">
>;

declare const lockRows: boolean;

const conditionalUpdate = pg
  .from(documents)
  .$if(lockRows, (query) => query.forUpdate());

const conditionalShare = mysql
  .from(documents)
  .when(lockRows, (query) => query.forShare());

const conditionalWait = pg
  .from(documents)
  .forShare()
  .when(lockRows, (query) => query.nowait());

export type ConditionalUpdateMethods = Check<
  Types.Equals<AvailableLocks<typeof conditionalUpdate>, never>
>;

export type ConditionalShareMethods = Check<
  Types.Equals<AvailableLocks<typeof conditionalShare>, never>
>;

export type ConditionalWaitMethods = Check<
  Types.Equals<AvailableLocks<typeof conditionalWait>, never>
>;

pg.from(documents)
  .when(lockRows, (query) => query.limit(1))
  .forUpdate()
  .$if(lockRows, (query) => query.offset(1))
  .nowait();

const noCtes = Object.freeze({});

type DocumentQuery = SelectQuery<
  { readonly documents: typeof documents },
  typeof documents,
  never,
  "pg",
  never,
  typeof noCtes
>;

const acceptDocumentQuery = (query: DocumentQuery) => query.compile("pg");

acceptDocumentQuery(pg.from(documents));

acceptDocumentQuery(pg.from(documents).forUpdate());

export type PublicLockStates = Check<
  Types.Equals<LockState, "unlocked" | "locked" | "nonblocking">
>;

const unlockedDocument = pg.from(documents);
const lockedDocument = unlockedDocument.forUpdate();

type RejectsAssignment<From, To> = From extends To ? false : true;

export type LegacyLockStateCannotNarrow = Check<
  RejectsAssignment<DocumentQuery, typeof unlockedDocument>
>;

export type ConditionalLockStateCannotNarrow = Check<
  RejectsAssignment<typeof conditionalUpdate, typeof unlockedDocument>
>;

export type LegacyLockStateCannotAssumeLocked = Check<
  RejectsAssignment<DocumentQuery, typeof lockedDocument>
>;

export type ConditionalWaitCannotAssumeLocked = Check<
  RejectsAssignment<typeof conditionalWait, typeof lockedDocument>
>;
