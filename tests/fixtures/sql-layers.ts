import { test } from "bun:test";

import { MysqlClient } from "@effect/sql-mysql2";
import { PgClient } from "@effect/sql-pg";
import type { PgTypes } from "@effect/sql-pg";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Effect, Redacted } from "effect";
import type { Config, Layer } from "effect";
import type { SqlClient, SqlError } from "effect/sql";

const {
  EQB_TEST_MARIADB_URL,
  EQB_TEST_MYSQL_URL,
  EQB_TEST_PGVECTOR_URL,
  EQB_TEST_POSTGRES_URL,
} = process.env;

const mysqlLayer = (url: string | undefined) =>
  url === undefined
    ? undefined
    : MysqlClient.layer({ maxConnections: 1, url: Redacted.make(url) });

export const sqliteLayer = SqliteClient.layer({ filename: ":memory:" });

const pgLayer = (url: string | undefined, types?: PgTypes.Registry) =>
  url === undefined
    ? undefined
    : PgClient.layerFrom(
        PgClient.makeClient({ url: Redacted.make(url), types })
      );

export const postgresLayer = pgLayer(EQB_TEST_POSTGRES_URL);

export const pgvectorLayer = pgLayer(EQB_TEST_PGVECTOR_URL);

export const postgresCodecLayer = (types: PgTypes.Registry) =>
  pgLayer(EQB_TEST_POSTGRES_URL, types);

export const mysql8Layer = mysqlLayer(EQB_TEST_MYSQL_URL);

export const mariadbLayer = mysqlLayer(EQB_TEST_MARIADB_URL);

type SqlLayer = Layer.Layer<
  SqlClient.SqlClient,
  Config.ConfigError | SqlError.SqlError
>;

export const testDatabase = <E>(
  name: string,
  layer: SqlLayer | undefined,
  program: Effect.Effect<void, E, SqlClient.SqlClient>
) => {
  if (layer === undefined) {
    test.skip(name);
  } else {
    test(name, async () => {
      await Effect.runPromise(Effect.provide(program, layer));
    });
  }
};
