import { expect } from "bun:test";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { Effect, FileSystem, Path, PlatformError } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql";
import { fromFileSystem } from "effect/sql/MigratorFileSystem";

import { alterTable, dropIndex, dropTable } from "../src/ddl.ts";
import {
  entries,
  extendedEntries,
  migrationHistory,
  parents,
  slugConstraint,
  slugIndex,
} from "./fixtures/ddl-migrations/tables.ts";
import {
  mariadbLayer,
  mysql8Layer,
  postgresLayer,
  sqliteLayer,
  testDatabase,
} from "./fixtures/sql-layers.ts";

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
  ["sqlite", sqliteLayer],
  ["pg", postgresLayer],
  ["mysql", mysql8Layer],
  ["mariadb", mariadbLayer],
] as const;

const migrate = Migrator.make({});

const fromFiles = migrate({
  loader: fromFileSystem(migrationFiles),
  table: migrationHistory.name,
}).pipe(Effect.provide([fileSystem, Path.layer]));

const runRecord = (migrations: Parameters<typeof Migrator.fromRecord>[0]) =>
  migrate({
    loader: Migrator.fromRecord(migrations),
    table: migrationHistory.name,
  });

const expectSqlError = (operation: Effect.Effect<unknown, SqlError.SqlError>) =>
  Effect.map(Effect.result(operation), (result) => {
    expect(result._tag).toBe("Failure");
  });

const cleanup = Effect.gen(function* dropMigrationFixtures() {
  yield* dropTable(entries, { ifExists: true });
  yield* dropTable(parents, { ifExists: true });
  yield* dropTable(migrationHistory, { ifExists: true });
});

for (const [dialect, layer] of dialects) {
  testDatabase(
    `${dialect} applies typed DDL through file and record migrations`,
    layer,
    Effect.gen(function* migrations() {
      const sql = yield* SqlClient.SqlClient;

      const parentTable = sql(parents.name);
      const entryTable = sql(entries.name);

      if (dialect === "sqlite") {
        yield* sql`PRAGMA foreign_keys = ON`;
      }

      expect(yield* fromFiles).toEqual([[1, "create"]]);
      expect(yield* fromFiles).toEqual([]);

      yield* sql`INSERT INTO ${parentTable} (id) VALUES (7)`;

      const insert = sql`INSERT INTO ${entryTable} (parent_id, slug, entry_title)
            VALUES (7, 'entry', 'First entry')`;

      yield* insert;
      yield* expectSqlError(insert);

      const first =
        yield* sql`SELECT id, parent_id, entry_title, obsolete, published FROM ${entryTable}`;

      expect(first).toEqual([
        {
          id: 1,
          parent_id: 7,
          entry_title: "First entry",
          obsolete: null,
          published: dialect === "pg" ? true : 1,
        },
      ]);

      yield* sql`UPDATE ${parentTable} SET id = 8 WHERE id = 7`;

      expect(yield* sql`SELECT parent_id FROM ${entryTable}`).toEqual([
        { parent_id: 8 },
      ]);

      yield* sql`DELETE FROM ${parentTable} WHERE id = 8`;

      expect(yield* sql`SELECT parent_id FROM ${entryTable}`).toEqual([
        { parent_id: null },
      ]);

      const alterEntries = alterTable(entries);

      const entryChanges = {
        "0002_edit": Effect.gen(function* editEntries() {
          yield* alterTable(extendedEntries).addColumn(extendedEntries.c.state);
          yield* alterEntries.renameColumn(entries.c.title, "headline");
          yield* alterEntries.dropColumn(entries.c.obsolete);
          yield* dropIndex(entries, slugIndex);

          if (dialect !== "sqlite") {
            yield* alterEntries.addConstraint(slugConstraint);
          }
        }),
      };

      expect(yield* runRecord(entryChanges)).toEqual([[2, "edit"]]);
      expect(yield* runRecord(entryChanges)).toEqual([]);

      expect(yield* sql`SELECT headline, state FROM ${entryTable}`).toEqual([
        { headline: "First entry", state: "draft" },
      ]);

      yield* expectSqlError(sql`SELECT obsolete FROM ${entryTable}`);

      const duplicateSlug = sql`INSERT INTO ${entryTable} (slug, headline)
            VALUES ('entry', 'Second entry')`;

      if (dialect !== "sqlite") {
        yield* expectSqlError(duplicateSlug);

        expect(
          yield* runRecord({
            "0003_drop_unique": alterEntries.dropConstraint(slugConstraint),
          })
        ).toEqual([[3, "drop_unique"]]);
      }

      yield* duplicateSlug;

      expect(
        yield* sql`SELECT headline FROM ${entryTable} ORDER BY id`
      ).toEqual([{ headline: "First entry" }, { headline: "Second entry" }]);

      expect(
        yield* runRecord({
          "0004_remove": Effect.andThen(dropTable(entries), dropTable(parents)),
        })
      ).toEqual([[4, "remove"]]);
      yield* expectSqlError(sql`SELECT id FROM ${entryTable}`);
    }).pipe(Effect.onExit(() => cleanup))
  );
}
