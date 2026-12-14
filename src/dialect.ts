import { Effect } from "effect";
import { SqlError } from "effect/sql";
import type { SqlClient } from "effect/sql";

import type { SqlDialect } from "./kernel/compile.ts";

export type Dialect = "portable" | SqlDialect;

declare const SourceDialectId: unique symbol;

export interface DialectSource<D extends SqlDialect = SqlDialect> {
  readonly [SourceDialectId]?: D;
}

export type MissingSourceDialect<S extends DialectSource> =
  S extends DialectSource<infer D> ? Exclude<SqlDialect, D> : never;

export type CheckDialect<D extends SqlDialect> = [D] extends [never]
  ? never
  : unknown;

declare const explicitDialect: unique symbol;
declare const dialectSensitive: unique symbol;

export type DialectSensitive<Needed extends boolean> = true extends Needed
  ? { readonly [dialectSensitive]?: true }
  : unknown;

export type NeedsDialectSensitivity<T> = T extends unknown
  ? typeof dialectSensitive extends keyof T
    ? true
    : false
  : never;

export type NeedsExplicitDialect<T> = T extends unknown
  ? typeof explicitDialect extends keyof T
    ? true
    : false
  : never;

export type ExplicitDialect<Needed extends boolean> = true extends Needed
  ? { readonly [explicitDialect]?: true }
  : unknown;

export interface ImplicitDialectExpression {
  readonly [explicitDialect]?: never;
}

export const getClientDialect = (client: SqlClient.SqlClient) =>
  client.onDialectOrElse({
    mysql: () => "mysql" as const,
    orElse: () => null,
    pg: () => "pg" as const,
    sqlite: () => "sqlite" as const,
  });

export const unsupportedDialect = (
  operation: string,
  message: string,
  cause: unknown = message
) =>
  Effect.fail(
    new SqlError.SqlError({
      reason: new SqlError.UnknownError({ cause, message, operation }),
    })
  );
