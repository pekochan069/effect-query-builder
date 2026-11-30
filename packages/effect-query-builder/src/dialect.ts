import { Effect } from "effect";
import { SqlError } from "effect/sql";
import type { SqlClient } from "effect/sql";

import type { SqlDialect } from "./kernel/compile.ts";

export type Dialect = "portable" | SqlDialect;

export type CheckDialect<D extends SqlDialect> = [D] extends [never]
  ? never
  : unknown;

declare const explicitDialect: unique symbol;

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
