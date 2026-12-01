import type { SQL } from "bun";
import { Effect, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, SqlError, Statement } from "effect/sql";
import type { SqlConnection } from "effect/sql";

import type { SelectDialect } from "../../src/index.ts";

const tryQuery = <A>(query: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) =>
      new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause }) }),
    try: query,
  });

const unsupported = (): never => {
  throw new Error("This SQL segment is unsupported by the Bun test client");
};

export const makeBunSqlClient = (
  connection: SQL,
  dialect: SelectDialect,
  onExecute?: () => void
) => {
  const run = async (sql: string, params: readonly unknown[]) =>
    await connection.unsafe<readonly SqlConnection.Row[]>(sql, [...params]);

  const execute: SqlConnection.Connection["execute"] = (
    sql,
    params,
    transform
  ) =>
    tryQuery(async () => {
      onExecute?.();
      const rows = await run(sql, params);

      return transform === undefined ? rows : transform(rows);
    });

  const executeValues: SqlConnection.Connection["executeValues"] = (
    sql,
    params
  ) =>
    tryQuery(
      async () =>
        await connection
          .unsafe<readonly (readonly unknown[])[]>(sql, [...params])
          .values()
    );

  return Effect.runSync(
    SqlClient.make({
      acquirer: Effect.succeed({
        execute,
        executeRaw: (sql, params) =>
          tryQuery(async () => await run(sql, params)),
        executeStream: (sql, params, transform) =>
          Stream.unwrap(
            Effect.map(execute(sql, params, transform), Stream.fromIterable)
          ),
        executeUnprepared: execute,
        executeValues,
        executeValuesUnprepared: executeValues,
      }),
      compiler: Statement.makeCompiler({
        dialect,
        onCustom: unsupported,
        onIdentifier: Statement.defaultEscape(dialect === "mysql" ? "`" : '"'),
        onRecordUpdate: unsupported,
        placeholder: dialect === "pg" ? (index) => `$${index}` : () => "?",
      }),
      driver: "bun-sql",
      spanAttributes: [],
    }).pipe(Effect.provide(Reactivity.layer))
  );
};
