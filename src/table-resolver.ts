import { Predicate, Schema } from "effect";
import type { Array as Arr, Cause, Effect } from "effect";
import type { SqlClient, SqlError } from "effect/sql";

import {
  encodedNativeParameter,
  inArray,
  isNull,
  makeExpression,
  or,
} from "./expression.ts";
import type { QueryResolver } from "./select-resolver.ts";
import { from } from "./select.ts";
import type { Column, TableSource } from "./table.ts";

type TableRow<T extends TableSource> = Effect.Success<
  ReturnType<T["decodeRow"]>
>;

type LookupKey<T extends TableSource> = Extract<
  keyof T["c"] & keyof TableRow<T>,
  string
>;

type TableResolver<
  T extends TableSource,
  K extends LookupKey<T>,
  Row,
> = QueryResolver<
  T["c"][K]["schema"],
  Row,
  SqlError.SqlError | Cause.NoSuchElementError,
  SqlClient.SqlClient | Effect.Services<ReturnType<T["decodeRow"]>>
>;

const lookupColumn = (table: TableSource, key: string) => {
  const column = Object.hasOwn(table.c, key) ? table.c[key] : undefined;

  if (column === undefined) {
    throw new TypeError(`Unknown lookup column ${table.name}.${key}`);
  }

  return column;
};

const lookupPredicate = (column: Column, keys: readonly unknown[]) => {
  const values = keys
    .values()
    .filter((value) => value !== null)
    .map((value) =>
      makeExpression(Schema.Unknown, encodedNativeParameter(column, value), [])
    )
    .toArray();

  const matches = inArray(column, values);

  return keys.includes(null) ? or(matches, isNull(column)) : matches;
};

const lookupKey = (row: TableRow<TableSource>, key: string) => {
  if (!Predicate.hasProperty(row, key)) {
    throw new TypeError(`Decoded table row is missing lookup key ${key}`);
  }

  return row[key];
};

export function findById<T extends TableSource, const K extends LookupKey<T>>(
  table: T,
  key: K
): TableResolver<T, K, TableRow<T>>;
export function findById(table: TableSource, key: string) {
  const column = lookupColumn(table, key);

  return from(table).toResolver({
    mode: "findById",
    request: column.schema,
    batch: (base, values) => base.where(lookupPredicate(column, values)),
    resultId: (row) => lookupKey(row, key),
  });
}

export function findByGroup<
  T extends TableSource,
  const K extends LookupKey<T>,
>(table: T, key: K): TableResolver<T, K, Arr.NonEmptyArray<TableRow<T>>>;
export function findByGroup(table: TableSource, key: string) {
  const column = lookupColumn(table, key);

  return from(table).toResolver({
    mode: "grouped",
    request: column.schema,
    requestGroupKey: (request) => request,
    batch: (base, values) => base.where(lookupPredicate(column, values)),
    resultGroupKey: (row) => lookupKey(row, key),
  });
}
