import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, SqlError, Statement } from "effect/sql";

import * as Ddl from "../src/ddl.ts";
import { alias, from, Table } from "../src/index.ts";
import type { SqlDialect } from "../src/kernel/compile.ts";

const compiler = Statement.makeCompilerSqlite();

const sqliteSql = (statement: Ddl.DdlStatement) =>
  compiler.compile(statement.toFragment("sqlite"), true)[0];

test("SQLite DROP TABLE leaves a same-named table in an attached schema", () => {
  using database = new Database(":memory:");

  const users = Table.fromSchema("users", Schema.Struct({ id: Schema.Int }));

  database.run("ATTACH DATABASE ':memory:' AS archive");
  database.run("CREATE TABLE archive.users (id INTEGER)");
  database.run(sqliteSql(Ddl.dropTable(users, { ifExists: true })));

  expect(
    database.query("SELECT name FROM archive.sqlite_schema").all()
  ).toEqual([{ name: "users" }]);
});

test("SQLite DROP INDEX leaves a same-named index in an attached schema", () => {
  using database = new Database(":memory:");

  const users = Table.fromSchema("users", Schema.Struct({ id: Schema.Int }));
  const index = { name: "users_idx", columns: [users.c.id] } as const;

  database.run("ATTACH DATABASE ':memory:' AS archive");
  database.run("CREATE TABLE archive.users (id INTEGER)");
  database.run("CREATE INDEX archive.users_idx ON users (id)");

  expect(() => database.run(sqliteSql(Ddl.dropIndex(users, index)))).toThrow(
    /no such index/u
  );
  expect(
    database.query("SELECT name FROM archive.sqlite_schema ORDER BY name").all()
  ).toEqual([{ name: "users" }, { name: "users_idx" }]);
});

test("SQLite ALTER and CREATE INDEX target the main table through a temporary shadow", () => {
  using database = new Database(":memory:");

  const users = Table.fromSchema("users", Schema.Struct({ id: Schema.Int }));
  const index = { name: "users_idx", columns: [users.c.id] } as const;

  database.run("CREATE TEMP TABLE users (id INTEGER)");
  database.run(sqliteSql(Ddl.createTable(users)));
  database.run(sqliteSql(Ddl.createIndex(users, index)));
  database.run(
    sqliteSql(Ddl.alterTable(users).renameColumn(users.c.id, "user_id"))
  );

  expect(
    database.query("SELECT name FROM main.sqlite_schema ORDER BY name").all()
  ).toEqual([{ name: "users" }, { name: "users_idx" }]);
  expect(database.query("SELECT user_id FROM main.users").all()).toEqual([]);
  expect(database.query("SELECT id FROM temp.users").all()).toEqual([]);
});

test("SQLite enforces non-null members of a composite primary key", () => {
  using database = new Database(":memory:");

  const revisions = Table.fromSchema(
    "revisions",
    Schema.Struct({
      documentId: Schema.NullOr(Schema.Int),
      revision: Schema.Int,
    }),
    { primaryKey: ["documentId", "revision"] }
  );

  database.run(sqliteSql(Ddl.createTable(revisions)));

  expect(() => database.run("INSERT INTO revisions VALUES (NULL, 1)")).toThrow(
    /NOT NULL constraint failed: revisions\.documentId/u
  );
});

test("auto increment requires the column to be the sole primary key", () => {
  const items = Table.fromSchema("items", Schema.Struct({ id: Schema.Int }), {
    columns: { id: { autoIncrement: true } },
  });

  expect(() => Ddl.createTable(items).toFragment("pg")).toThrow(
    "An autoIncrement column must be the sole primary key"
  );
});

test("CREATE and DROP TABLE existence clauses are opt-in", () => {
  const items = Table.fromSchema("items", Schema.Struct({ id: Schema.Int }));

  expect(
    compiler.compile(Ddl.createTable(items).toFragment("pg"), true)
  ).toEqual(['CREATE TABLE "items" ("id" INTEGER NOT NULL)', []]);
  expect(compiler.compile(Ddl.dropTable(items).toFragment("pg"), true)).toEqual(
    ['DROP TABLE "items"', []]
  );
});

const owners = Table.fromSchema(
  { schema: "data.part", name: "owners" },
  Schema.Struct({ id: Schema.Int }),
  { primaryKey: "id", columns: { id: { name: "owner_pk" } } }
);

const records = Table.fromSchema(
  { schema: "data.part", name: 're"cord`s' },
  Schema.Struct({
    id: Schema.Int,
    ownerId: Schema.NullOr(Schema.Int),
    enabled: Schema.Boolean,
    payload: Schema.fromJsonString(Schema.Json),
    slug: Schema.String,
  }),
  {
    columns: {
      id: { autoIncrement: true },
      ownerId: { name: "owner_fk" },
      slug: { default: "'new'", sqlType: "VARCHAR(40)" },
    },
    foreignKeys: [
      {
        columns: ["ownerId"],
        onDelete: "SET NULL",
        onUpdate: "CASCADE",
        references: [owners.c.id],
      },
    ],
    primaryKey: "id",
    unique: [["slug"]],
  }
);

test.each([
  [
    "pg",
    `CREATE TABLE IF NOT EXISTS "data.part"."re""cord\`s" ("id" SERIAL NOT NULL, "owner_fk" INTEGER, "enabled" BOOLEAN NOT NULL, "payload" JSONB NOT NULL, "slug" VARCHAR(40) NOT NULL DEFAULT 'new', PRIMARY KEY ("id"), UNIQUE ("slug"), FOREIGN KEY ("owner_fk") REFERENCES "data.part"."owners" ("owner_pk") ON DELETE SET NULL ON UPDATE CASCADE)`,
    'DROP TABLE IF EXISTS "data.part"."re""cord`s"',
  ],
  [
    "sqlite",
    `CREATE TABLE IF NOT EXISTS "data.part"."re""cord\`s" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "owner_fk" INTEGER, "enabled" INTEGER NOT NULL, "payload" TEXT NOT NULL, "slug" VARCHAR(40) NOT NULL DEFAULT 'new', UNIQUE ("slug"), FOREIGN KEY ("owner_fk") REFERENCES "owners" ("owner_pk") ON DELETE SET NULL ON UPDATE CASCADE)`,
    'DROP TABLE IF EXISTS "data.part"."re""cord`s"',
  ],
  [
    "mysql",
    "CREATE TABLE IF NOT EXISTS `data.part`.`re\"cord``s` (`id` INTEGER NOT NULL AUTO_INCREMENT, `owner_fk` INTEGER, `enabled` BOOLEAN NOT NULL, `payload` JSON NOT NULL, `slug` VARCHAR(40) NOT NULL DEFAULT 'new', PRIMARY KEY (`id`), UNIQUE (`slug`), FOREIGN KEY (`owner_fk`) REFERENCES `data.part`.`owners` (`owner_pk`) ON DELETE SET NULL ON UPDATE CASCADE)",
    'DROP TABLE IF EXISTS `data.part`.`re"cord``s`',
  ],
] as const satisfies readonly (readonly [SqlDialect, string, string])[])(
  "%s DDL uses table metadata and quotes each identifier segment",
  (dialect, create, drop) => {
    expect(
      compiler.compile(
        Ddl.createTable(records, { ifNotExists: true }).toFragment(dialect),
        true
      )
    ).toEqual([create, []]);
    expect(
      compiler.compile(
        Ddl.dropTable(records, { ifExists: true }).toFragment(dialect),
        true
      )
    ).toEqual([drop, []]);
  }
);

test.each([
  [
    "pg",
    'CREATE UNIQUE INDEX "records.owner" ON "data.part"."re""cord`s" ("owner_fk", "slug")',
    'DROP INDEX "data.part"."records.owner"',
  ],
  [
    "sqlite",
    'CREATE UNIQUE INDEX "data.part"."records.owner" ON "re""cord`s" ("owner_fk", "slug")',
    'DROP INDEX "data.part"."records.owner"',
  ],
  [
    "mysql",
    'CREATE UNIQUE INDEX `records.owner` ON `data.part`.`re"cord``s` (`owner_fk`, `slug`)',
    'DROP INDEX `records.owner` ON `data.part`.`re"cord``s`',
  ],
] as const satisfies readonly (readonly [SqlDialect, string, string])[])(
  "%s DDL qualifies index names and uses the table's physical columns",
  (dialect, create, drop) => {
    const index = {
      columns: [records.c.ownerId, records.c.slug],
      name: "records.owner",
      unique: true,
    } as const;

    expect(
      compiler.compile(
        Ddl.createIndex(records, index).toFragment(dialect),
        true
      )
    ).toEqual([create, []]);
    expect(
      compiler.compile(Ddl.dropIndex(records, index).toFragment(dialect), true)
    ).toEqual([drop, []]);
  }
);

test("typed ALTER columns render their physical names and data types", () => {
  const alter = Ddl.alterTable(records);

  const statements = [
    alter.addColumn(records.c.slug),
    alter.renameColumn(records.c.ownerId, 'own"er'),
    alter.dropColumn(records.c.ownerId),
  ];

  expect(
    statements.map((statement) =>
      compiler.compile(statement.toFragment("sqlite"), true)
    )
  ).toEqual([
    [
      `ALTER TABLE "data.part"."re""cord\`s" ADD COLUMN "slug" VARCHAR(40) NOT NULL DEFAULT 'new'`,
      [],
    ],
    [
      'ALTER TABLE "data.part"."re""cord`s" RENAME COLUMN "owner_fk" TO "own""er"',
      [],
    ],
    ['ALTER TABLE "data.part"."re""cord`s" DROP COLUMN "owner_fk"', []],
  ]);
});

test("ALTER adds named PostgreSQL constraints and drops each MySQL constraint kind", () => {
  const alter = Ddl.alterTable(records);

  const foreignKey = {
    columns: [records.c.ownerId],
    kind: "foreignKey",
    name: "records_owner_fk",
    onDelete: "SET NULL",
    onUpdate: "CASCADE",
    references: [owners.c.id],
  } as const;

  const unique = {
    columns: [records.c.slug],
    kind: "unique",
    name: "slug_key",
  } as const;

  const primaryKey = {
    columns: [records.c.id],
    kind: "primaryKey",
    name: "records_pkey",
  } as const;

  expect(
    [foreignKey, unique, primaryKey].map((constraint) =>
      compiler.compile(alter.addConstraint(constraint).toFragment("pg"), true)
    )
  ).toEqual([
    [
      'ALTER TABLE "data.part"."re""cord`s" ADD CONSTRAINT "records_owner_fk" FOREIGN KEY ("owner_fk") REFERENCES "data.part"."owners" ("owner_pk") ON DELETE SET NULL ON UPDATE CASCADE',
      [],
    ],
    [
      'ALTER TABLE "data.part"."re""cord`s" ADD CONSTRAINT "slug_key" UNIQUE ("slug")',
      [],
    ],
    [
      'ALTER TABLE "data.part"."re""cord`s" ADD CONSTRAINT "records_pkey" PRIMARY KEY ("id")',
      [],
    ],
  ]);
  expect(
    [foreignKey, unique, primaryKey].map((constraint) =>
      compiler.compile(
        alter.dropConstraint(constraint).toFragment("mysql"),
        true
      )
    )
  ).toEqual([
    [
      'ALTER TABLE `data.part`.`re"cord``s` DROP FOREIGN KEY `records_owner_fk`',
      [],
    ],
    ['ALTER TABLE `data.part`.`re"cord``s` DROP INDEX `slug_key`', []],
    ['ALTER TABLE `data.part`.`re"cord``s` DROP PRIMARY KEY', []],
  ]);
});

test("unsupported SQLite constraints and missing column types fail as SQL errors before acquiring a connection", () => {
  const client = Effect.runSync(
    SqlClient.make({
      acquirer: Effect.fail(
        new SqlError.SqlError({
          reason: new SqlError.UnknownError({
            cause: "unexpected acquisition",
            message: "unexpected acquisition",
          }),
        })
      ),
      compiler,
      driver: "sqlite-test",
      spanAttributes: [],
    }).pipe(Effect.provide(Reactivity.layer))
  );

  const unknownStorage = Table.fromSchema(
    "opaque",
    Schema.Struct({ payload: Schema.Struct({ id: Schema.Int }) })
  );

  const alter = Ddl.alterTable(records);

  const constraint = {
    kind: "unique",
    name: "slug_key",
    columns: [records.c.slug],
  } as const;

  const statements = [
    alter.addConstraint(constraint),
    alter.dropConstraint(constraint),
    Ddl.createTable(unknownStorage),
  ];

  expect(() => statements[0]?.toFragment("sqlite")).toThrow(TypeError);
  expect(
    statements.map(
      (statement) =>
        Effect.runSync(
          Effect.flip(
            Effect.provideService(statement, SqlClient.SqlClient, client)
          )
        ).message
    )
  ).toEqual([
    "SQLite does not support adding or dropping table constraints with ALTER TABLE",
    "SQLite does not support adding or dropping table constraints with ALTER TABLE",
    "No SQL type for opaque.payload on sqlite; set its sqlType",
  ]);
});

test("SQLite rejects foreign keys between attached schemas that only differ by non-ASCII case", () => {
  const parent = Table.fromSchema(
    { schema: "Ä", name: "parent" },
    Schema.Struct({ id: Schema.Int }),
    { primaryKey: "id" }
  );

  const child = Table.fromSchema(
    { schema: "ä", name: "child" },
    Schema.Struct({ parentId: Schema.Int }),
    { foreignKeys: [{ columns: ["parentId"], references: [parent.c.id] }] }
  );

  expect(() => Ddl.createTable(child).toFragment("sqlite")).toThrow(
    "SQLite foreign keys must reference a table in the same schema"
  );
});

test("CREATE TABLE rejects foreign keys to query aliases", () => {
  const ownerAlias = alias(owners, "owner_alias");

  const child = Table.fromSchema(
    "child",
    Schema.Struct({ parentId: Schema.Int }),
    { foreignKeys: [{ columns: ["parentId"], references: [ownerAlias.c.id] }] }
  );

  expect(() => Ddl.createTable(child).toFragment("pg")).toThrow(
    "Foreign keys must reference columns from a table definition"
  );
});

test("ALTER TABLE rejects foreign keys to derived query tables", () => {
  const derivedOwners = from(owners).as("derived_owners");

  const statement = Ddl.alterTable(records).addConstraint({
    kind: "foreignKey",
    columns: [records.c.ownerId],
    name: "records_owner_fk",
    references: [derivedOwners.c.id],
  });

  expect(() => statement.toFragment("pg")).toThrow(
    "Foreign keys must reference columns from a table definition"
  );
});

test("DDL rejects stale columns with the same logical key and table name", () => {
  const previous = Table.fromSchema(
    "items",
    Schema.Struct({ id: Schema.Int }),
    {
      columns: { id: { name: "old_id" } },
    }
  );

  const current = Table.fromSchema("items", Schema.Struct({ id: Schema.Int }));

  const statement = Ddl.createIndex(current, {
    columns: [previous.c.id],
    name: "idx",
  });

  expect(() => statement.toFragment("pg")).toThrow(
    "DDL requires a column from the table definition"
  );
});

test("DDL snapshots index and foreign key options before compiling", () => {
  const indexColumns: [typeof records.c.slug] = [records.c.slug];
  const index = { columns: indexColumns, name: "slug_index", unique: true };
  const referenceColumns: [typeof owners.c.id] = [owners.c.id];

  const constraint = {
    columns: [records.c.ownerId] as const,
    kind: "foreignKey" as const,
    name: "owner_fk_constraint",
    references: referenceColumns,
  };

  const createIndex = Ddl.createIndex(records, index);
  const addForeignKey = Ddl.alterTable(records).addConstraint(constraint);
  indexColumns.pop();
  index.unique = false;
  referenceColumns.pop();

  expect(compiler.compile(createIndex.toFragment("pg"), true)).toEqual([
    'CREATE UNIQUE INDEX "slug_index" ON "data.part"."re""cord`s" ("slug")',
    [],
  ]);
  expect(compiler.compile(addForeignKey.toFragment("pg"), true)).toEqual([
    'ALTER TABLE "data.part"."re""cord`s" ADD CONSTRAINT "owner_fk_constraint" FOREIGN KEY ("owner_fk") REFERENCES "data.part"."owners" ("owner_pk")',
    [],
  ]);
});

test("DDL rejects an unrecognized ALTER constraint kind", () => {
  const alter = Ddl.alterTable(records);

  const constraint = {
    kind: "unique" as const,
    name: "slug_key",
    columns: [records.c.slug] as const,
  };

  Reflect.set(constraint, "kind", "check");

  const statements = [
    alter.addConstraint(constraint),
    alter.dropConstraint(constraint),
  ];

  for (const statement of statements) {
    expect(() => statement.toFragment("pg")).toThrow(
      "Unsupported table constraint kind"
    );
  }
});
