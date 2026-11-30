import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { SQL } from "bun";
import { Effect, FileSystem, Path, PlatformError } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql";
import { fromFileSystem } from "effect/sql/MigratorFileSystem";

import { alterTable, dropIndex, dropTable } from "../src/ddl.ts";
import { makeBunSqlClient } from "./fixtures/bun-sql-client.ts";
import {
  entries,
  extendedEntries,
  migrationHistory,
  parents,
  slugConstraint,
  slugIndex,
} from "./fixtures/ddl-migrations/tables.ts";

const migrationFiles = fileURLToPath(
  new URL("fixtures/ddl-migrations/", import.meta.url)
);

const fileSystem = FileSystem.layerNoop({
  readDirectory: (path) =>
    Effect.tryPromise({
      try: async () => await readdir(path),
      catch: (cause) =>
        PlatformError.systemError({
          _tag: "Unknown",
          cause,
          method: "readdir",
          module: "FileSystem",
          pathOrDescriptor: path,
        }),
    }),
});

const dialects = [
  ["sqlite", ":memory:"],
  ["pg", process.env.EQB_TEST_POSTGRES_URL],
  ["mysql", process.env.EQB_TEST_MYSQL_URL],
] as const;

const migrate = Migrator.make({});

for (const [dialect, url] of dialects) {
  test.skipIf(url === undefined)(
    `${dialect} applies typed DDL through file and record migrations`,
    async () => {
      const pool = new SQL(url ?? ":memory:");

      try {
        using connection =
          dialect === "sqlite" ? undefined : await pool.reserve();

        const sql = makeBunSqlClient(connection ?? pool, dialect);
        const run = Effect.runPromiseWith(SqlClient.SqlClient.context(sql));

        const fromFiles = migrate({
          loader: fromFileSystem(migrationFiles),
          table: migrationHistory.name,
        }).pipe(Effect.provide([fileSystem, Path.layer]));

        const runRecord = async (
          migrations: Parameters<typeof Migrator.fromRecord>[0]
        ) =>
          await run(
            migrate({
              loader: Migrator.fromRecord(migrations),
              table: migrationHistory.name,
            })
          );

        const expectSqlError = async (
          operation: Effect.Effect<unknown, SqlError.SqlError>
        ) => {
          const result = await run(Effect.result(operation));

          expect(result._tag).toBe("Failure");
        };

        const parentTable = sql(parents.name);
        const entryTable = sql(entries.name);

        try {
          if (dialect === "sqlite") {
            await run(sql`PRAGMA foreign_keys = ON`);
          }

          expect(await run(fromFiles)).toEqual([[1, "create"]]);
          expect(await run(fromFiles)).toEqual([]);

          await run(sql`INSERT INTO ${parentTable} (id) VALUES (7)`);

          const insert = sql`INSERT INTO ${entryTable} (parent_id, slug, entry_title)
            VALUES (7, 'entry', 'First entry')`;

          await run(insert);
          await expectSqlError(insert);

          const first = await run(
            sql`SELECT id, parent_id, entry_title, obsolete, published FROM ${entryTable}`
          );

          expect(first).toEqual([
            {
              id: 1,
              parent_id: 7,
              entry_title: "First entry",
              obsolete: null,
              published: dialect === "pg" ? true : 1,
            },
          ]);

          await run(sql`UPDATE ${parentTable} SET id = 8 WHERE id = 7`);

          expect(await run(sql`SELECT parent_id FROM ${entryTable}`)).toEqual([
            { parent_id: 8 },
          ]);

          await run(sql`DELETE FROM ${parentTable} WHERE id = 8`);

          expect(await run(sql`SELECT parent_id FROM ${entryTable}`)).toEqual([
            { parent_id: null },
          ]);

          const alterEntries = alterTable(entries);

          const entryChanges = {
            "0002_edit": Effect.gen(function* editEntries() {
              yield* alterTable(extendedEntries).addColumn(
                extendedEntries.c.state
              );
              yield* alterEntries.renameColumn(entries.c.title, "headline");
              yield* alterEntries.dropColumn(entries.c.obsolete);
              yield* dropIndex(entries, slugIndex);

              if (dialect !== "sqlite") {
                yield* alterEntries.addConstraint(slugConstraint);
              }
            }),
          };

          expect(await runRecord(entryChanges)).toEqual([[2, "edit"]]);
          expect(await runRecord(entryChanges)).toEqual([]);

          expect(
            await run(sql`SELECT headline, state FROM ${entryTable}`)
          ).toEqual([{ headline: "First entry", state: "draft" }]);

          await expectSqlError(sql`SELECT obsolete FROM ${entryTable}`);

          const duplicateSlug = sql`INSERT INTO ${entryTable} (slug, headline)
            VALUES ('entry', 'Second entry')`;

          if (dialect !== "sqlite") {
            await expectSqlError(duplicateSlug);

            expect(
              await runRecord({
                "0003_drop_unique": alterEntries.dropConstraint(slugConstraint),
              })
            ).toEqual([[3, "drop_unique"]]);
          }

          await run(duplicateSlug);

          expect(
            await run(sql`SELECT headline FROM ${entryTable} ORDER BY id`)
          ).toEqual([
            { headline: "First entry" },
            { headline: "Second entry" },
          ]);

          expect(
            await runRecord({
              "0004_remove": Effect.andThen(
                dropTable(entries),
                dropTable(parents)
              ),
            })
          ).toEqual([[4, "remove"]]);
          await expectSqlError(sql`SELECT id FROM ${entryTable}`);
        } finally {
          await run(dropTable(entries, { ifExists: true }));
          await run(dropTable(parents, { ifExists: true }));
          await run(dropTable(migrationHistory, { ifExists: true }));
        }
      } finally {
        await pool.close();
      }
    }
  );
}
