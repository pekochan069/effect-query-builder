import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Effect, Exit, Schema } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, SqlError, Statement } from "effect/sql";

import * as Ddl from "../src/ddl.ts";
import { alias, defineSqlType, from, Table } from "../src/index.ts";
import type { SqlDialect } from "../src/kernel/compile.ts";

const compiler = Statement.makeCompilerSqlite();

const sqliteSql = (statement: Ddl.DdlStatement<"sqlite">) =>
  compiler.compile(statement.toFragment("sqlite"), true)[0];

const makeRejectingClient = (dialect: Statement.Dialect = "sqlite") =>
  Effect.runSync(
    SqlClient.make({
      acquirer: Effect.fail(
        new SqlError.SqlError({
          reason: new SqlError.UnknownError({
            cause: "unexpected acquisition",
            message: "unexpected acquisition",
          }),
        })
      ),
      compiler: Statement.makeCompiler({
        dialect,
        onCustom: () => ["", []],
        onIdentifier: Statement.defaultEscape('"'),
        onRecordUpdate: () => ["", []],
        placeholder: () => "?",
      }),
      driver: `${dialect}-test`,
      spanAttributes: [],
    }).pipe(Effect.provide(Reactivity.layer))
  );

const expectDdlError = (
  statement: Ddl.DdlStatement<never>,
  client: SqlClient.SqlClient,
  operation: string,
  message: string
) => {
  const execution = Effect.runSyncExit(
    Effect.provideService(statement, SqlClient.SqlClient, client)
  );

  expect(Exit.findError(execution)).toMatchObject({
    _tag: "Success",
    success: { _tag: "SqlError", reason: { message, operation } },
  });
};

test("rejects a missing native dialect before acquiring a SQL connection", () => {
  const address = defineSqlType({ pg: { name: "inet" } });

  const hosts = Table.fromSchema(
    "hosts",
    Schema.Struct({ address: Schema.String }),
    { columns: { address: { nativeType: address } } }
  );

  expectDdlError(
    Ddl.createTable(hosts),
    makeRejectingClient(),
    "CREATE TABLE",
    "No SQL type for hosts.address on sqlite; declare its nativeType or set its sqlType"
  );
});

test("ALTER TABLE rejects a missing native dialect before acquiring a SQL connection", () => {
  const address = defineSqlType({ pg: { name: "inet" } });

  const hosts = Table.fromSchema(
    "hosts",
    Schema.Struct({ address: Schema.String }),
    { columns: { address: { nativeType: address } } }
  );

  expectDdlError(
    Ddl.alterTable(hosts).addColumn(hosts.c.address),
    makeRejectingClient(),
    "ALTER TABLE",
    "No SQL type for hosts.address on sqlite; declare its nativeType or set its sqlType"
  );
});

test("uses an explicit SQL type for a fallback dialect", () => {
  const address = defineSqlType({ pg: { name: "inet" } });

  const hosts = Table.fromSchema(
    "hosts",
    Schema.Struct({ address: Schema.String }),
    {
      columns: {
        address: { nativeType: address, sqlType: { sqlite: "BLOB" } },
      },
    }
  );

  expect(sqliteSql(Ddl.createTable(hosts))).toBe(
    'CREATE TABLE "main"."hosts" ("address" BLOB NOT NULL)'
  );
});

test("captures inherited SQL type declarations, accessors, and hooks", () => {
  class Descriptor {
    readonly name = "enum";
    readonly #value = "pending";

    get ddl() {
      return `ENUM('${this.#value}','done')`;
    }

    bind(value: string) {
      return `${this.#value}:${value}`;
    }

    read(column: Statement.Fragment) {
      return Statement.fragment([
        Statement.literal(this.#value),
        ...column.segments,
      ]);
    }
    get mysql() {
      return this;
    }
  }

  const nativeType = defineSqlType<{ readonly mysql: Descriptor }>(
    new Descriptor()
  );

  const column = Statement.fragment([Statement.literal("done")]);

  expect(nativeType.mysql?.ddl).toBe("ENUM('pending','done')");
  expect(nativeType.mysql?.bind?.("done")).toBe("pending:done");
  expect(nativeType.mysql?.read?.(column)).toEqual(
    Statement.fragment([Statement.literal("pending"), ...column.segments])
  );
});

test("renders native SQL modifiers, qualified names, arrays, and custom DDL", () => {
  const pg = Table.fromSchema(
    "measurements",
    Schema.Struct({
      amount: Schema.Number,
      pair: Schema.Unknown,
      domain: Schema.String,
      colors: Schema.Array(Schema.String),
    }),
    {
      columns: {
        amount: {
          nativeType: defineSqlType({
            pg: { name: "numeric", modifiers: [12, 2] },
          }),
        },
        colors: {
          nativeType: defineSqlType({
            pg: { name: ['App"Types', "Color"], array: true },
          }),
        },
        domain: {
          nativeType: defineSqlType({ pg: { name: ["App.Types", "Label"] } }),
        },
        pair: {
          nativeType: defineSqlType({
            pg: { name: ["App Types", "Point Pair"] },
          }),
        },
      },
    }
  );

  const mysql = Table.fromSchema(
    "tasks",
    Schema.Struct({ id: Schema.Int, state: Schema.String }),
    {
      columns: {
        id: {
          nativeType: defineSqlType({
            mysql: { name: "bigint unsigned", ddl: "BIGINT UNSIGNED" },
          }),
        },
        state: {
          nativeType: defineSqlType({
            mysql: { name: "enum", ddl: "ENUM('pending','done')" },
          }),
        },
      },
    }
  );

  expect(compiler.compile(Ddl.createTable(pg).toFragment("pg"), true)).toEqual([
    'CREATE TABLE "measurements" ("amount" numeric(12,2) NOT NULL, "pair" "App Types"."Point Pair", "domain" "App.Types"."Label" NOT NULL, "colors" "App""Types"."Color"[] NOT NULL)',
    [],
  ]);
  expect(
    compiler.compile(Ddl.createTable(mysql).toFragment("mysql"), true)
  ).toEqual([
    "CREATE TABLE `tasks` (`id` BIGINT UNSIGNED NOT NULL, `state` ENUM('pending','done') NOT NULL)",
    [],
  ]);
  expect(
    compiler.compile(
      Ddl.alterTable(pg).addColumn(pg.c.colors).toFragment("pg"),
      true
    )
  ).toEqual([
    'ALTER TABLE "measurements" ADD COLUMN "colors" "App""Types"."Color"[] NOT NULL',
    [],
  ]);
});

test("quotes each MySQL native SQL type identifier with backticks", () => {
  const tags = Table.fromSchema(
    "tags",
    Schema.Struct({ value: Schema.String }),
    {
      columns: {
        value: {
          nativeType: defineSqlType({
            mysql: { name: ["app`types", "tag`set"] },
          }),
        },
      },
    }
  );

  expect(
    compiler.compile(Ddl.createTable(tags).toFragment("mysql"), true)
  ).toEqual([
    "CREATE TABLE `tags` (`value` `app``types`.`tag``set` NOT NULL)",
    [],
  ]);
});

test("omits empty native SQL modifier lists", () => {
  using database = new Database(":memory:");

  const nativeType = defineSqlType({
    sqlite: { name: "INTEGER", modifiers: [] },
  });

  const values = Table.fromSchema(
    "numbers",
    Schema.Struct({ value: Schema.Int }),
    {
      columns: { value: { nativeType } },
    }
  );

  const sql = sqliteSql(Ddl.createTable(values));
  expect(sql).toBe('CREATE TABLE "main"."numbers" ("value" INTEGER NOT NULL)');
  database.run(sql);
});

test("SQLite STRICT preserves the text stored in a native ANY column", () => {
  using database = new Database(":memory:");
  const schema = Schema.Struct({ value: Schema.String });

  const options = {
    columns: {
      value: { nativeType: defineSqlType({ sqlite: { name: "ANY" } }) },
    },
  };

  const ordinary = Table.fromSchema("ordinary_values", schema, options);
  const strict = Table.fromSchema("strict_values", schema, options);

  database.run(sqliteSql(Ddl.createTable(ordinary)));
  database.run(
    sqliteSql(Ddl.createTable(strict, { ifNotExists: true, strict: true }))
  );
  database.run("INSERT INTO ordinary_values VALUES (?)", ["000123"]);
  database.run("INSERT INTO strict_values VALUES (?)", ["000123"]);

  expect(database.query("SELECT value FROM ordinary_values").get()).toEqual({
    value: 123,
  });
  expect(database.query("SELECT value FROM strict_values").get()).toEqual({
    value: "000123",
  });
});

test("leaves strict column type validation to SQLite", () => {
  using database = new Database(":memory:");

  const table = Table.fromSchema(
    "invalid",
    Schema.Struct({ value: Schema.String }),
    { columns: { value: { sqlType: { sqlite: "VARCHAR(20)" } } } }
  );

  const sql = sqliteSql(Ddl.createTable(table, { strict: true }));

  expect(() => database.run(sql)).toThrow(/unknown datatype/iu);
});

test("rejects STRICT on other SQL clients before acquiring a connection", () => {
  const table = Table.fromSchema("values", Schema.Struct({ id: Schema.Int }));
  const statement = Ddl.createTable(table, { strict: true });

  for (const dialect of ["pg", "mysql"] as const) {
    expectDdlError(
      statement,
      makeRejectingClient(dialect),
      "CREATE TABLE",
      "CREATE TABLE STRICT is only supported by SQLite"
    );
  }
});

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

test.each([
  ["a different column", ["otherId"]],
  ["a composite key", ["id", "otherId"]],
] as const)("auto increment rejects %s as its primary key", (_, primaryKey) => {
  const items = Table.fromSchema(
    "items",
    Schema.Struct({ id: Schema.Int, otherId: Schema.Int }),
    { columns: { id: { autoIncrement: true } }, primaryKey }
  );

  expect(() => Ddl.createTable(items).toFragment("pg")).toThrow(
    "An autoIncrement column must be the sole primary key"
  );
});

test("auto increment rejects an explicit default", () => {
  const items = Table.fromSchema("items", Schema.Struct({ id: Schema.Int }), {
    columns: { id: { autoIncrement: true, default: "1" } },
    primaryKey: "id",
  });

  expect(() => Ddl.createTable(items).toFragment("pg")).toThrow(
    "An autoIncrement column cannot have an explicit default"
  );
});

test.each([
  ["empty", ""],
  ["whitespace-only", " \t\n"],
] as const)("DDL rejects %s column defaults", (_, defaultExpression) => {
  const items = Table.fromSchema("items", Schema.Struct({ id: Schema.Int }), {
    columns: { id: { default: defaultExpression } },
  });

  const client = makeRejectingClient();
  const message = "Default SQL expression for items.id must not be empty";

  const statements = [
    ["CREATE TABLE", Ddl.createTable(items)],
    ["ALTER TABLE", Ddl.alterTable(items).addColumn(items.c.id)],
  ] as const;

  for (const [operation, statement] of statements) {
    expect(() => statement.toFragment("sqlite")).toThrow(message);
    expectDdlError(statement, client, operation, message);
  }
});

test.each(["pg", "sqlite", "mysql"] as const)(
  "%s auto increment rejects a noninteger SQL type",
  (dialect) => {
    const items = Table.fromSchema("items", Schema.Struct({ id: Schema.Int }), {
      columns: { id: { autoIncrement: true, sqlType: "TEXT" } },
      primaryKey: "id",
    });

    expect(() => Ddl.createTable(items).toFragment(dialect)).toThrow(
      `An autoIncrement column requires an integer SQL type on ${dialect}`
    );
  }
);

test.each([
  ["pg", "SMALLINT", '"id" SMALLSERIAL NOT NULL'],
  ["pg", "BIGINT", '"id" BIGSERIAL NOT NULL'],
  ["mysql", "BIGINT UNSIGNED", "`id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT"],
  [
    "mysql",
    "SMALLINT(5) UNSIGNED ZEROFILL",
    "`id` SMALLINT(5) UNSIGNED ZEROFILL NOT NULL AUTO_INCREMENT",
  ],
] as const)(
  "%s auto increment renders the identity type for %s",
  (dialect, sqlType, expected) => {
    const items = Table.fromSchema("items", Schema.Struct({ id: Schema.Int }), {
      columns: { id: { autoIncrement: true, sqlType } },
      primaryKey: "id",
    });

    const [sql] = compiler.compile(
      Ddl.createTable(items).toFragment(dialect),
      true
    );

    expect(sql).toContain(expected);
  }
);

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

test("SQLite CREATE INDEX permits duplicate values by default", () => {
  using database = new Database(":memory:");

  const items = Table.fromSchema(
    "items",
    Schema.Struct({ slug: Schema.String })
  );

  const index = Ddl.createIndex(items, {
    columns: [items.c.slug],
    name: "items_slug",
  });

  expect(sqliteSql(index)).toBe(
    'CREATE INDEX "main"."items_slug" ON "items" ("slug")'
  );
  database.run(sqliteSql(Ddl.createTable(items)));
  database.run(sqliteSql(index));
  expect(
    database.query("INSERT INTO items VALUES ('a'), ('a') RETURNING slug").all()
  ).toEqual([{ slug: "a" }, { slug: "a" }]);
});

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

test.each([
  [
    "pg",
    'ALTER TABLE "data.part"."re""cord`s" ADD COLUMN "id" SERIAL NOT NULL PRIMARY KEY',
  ],
  [
    "mysql",
    'ALTER TABLE `data.part`.`re"cord``s` ADD COLUMN `id` INTEGER NOT NULL AUTO_INCREMENT PRIMARY KEY',
  ],
] as const)(
  "%s ALTER adds an auto increment column as its primary key",
  (dialect, expected) => {
    const statement = Ddl.alterTable(records).addColumn(records.c.id);

    expect(compiler.compile(statement.toFragment(dialect), true)).toEqual([
      expected,
      [],
    ]);
  }
);

test("SQLite ALTER rejects adding an auto increment column", () => {
  const statement = Ddl.alterTable(records).addColumn(records.c.id);

  expect(() => statement.toFragment("sqlite")).toThrow(
    "SQLite does not support adding an autoIncrement column with ALTER TABLE"
  );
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

test("PostgreSQL ALTER drops a constraint by its quoted name", () => {
  const statement = Ddl.alterTable(records).dropConstraint({
    kind: "unique",
    name: 'slug"key',
  });

  expect(compiler.compile(statement.toFragment("pg"), true)).toEqual([
    'ALTER TABLE "data.part"."re""cord`s" DROP CONSTRAINT "slug""key"',
    [],
  ]);
});

test("MySQL rejects the SET DEFAULT foreign key action accepted by PostgreSQL", () => {
  const child = Table.fromSchema(
    "child",
    Schema.Struct({ ownerId: Schema.Int }),
    {
      foreignKeys: [
        {
          columns: ["ownerId"],
          onDelete: "SET DEFAULT",
          references: [owners.c.id],
        },
      ],
    }
  );

  const statement = Ddl.createTable(child);
  const [sql] = compiler.compile(statement.toFragment("pg"), true);

  expect(sql).toContain(
    'REFERENCES "data.part"."owners" ("owner_pk") ON DELETE SET DEFAULT'
  );
  expect(() => statement.toFragment("mysql")).toThrow(
    "Unsupported ON DELETE foreign key action on mysql"
  );
});

test("ALTER rejects an unrecognized foreign key action", () => {
  const constraint = {
    columns: [records.c.ownerId],
    kind: "foreignKey",
    name: "records_owner_fk",
    onUpdate: "CASCADE",
    references: [owners.c.id],
  } as const;

  Reflect.set(constraint, "onUpdate", "INVALID");

  const statement = Ddl.alterTable(records).addConstraint(constraint);

  expect(() => statement.toFragment("pg")).toThrow(
    "Unsupported ON UPDATE foreign key action on pg"
  );
});

test("unsupported SQLite constraints and missing column types fail as SQL errors before acquiring a connection", () => {
  const client = makeRejectingClient();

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

test("DDL reports an unsupported SQL driver before acquiring a connection", () => {
  expectDdlError(
    Ddl.createTable(records),
    makeRejectingClient("mssql"),
    "CREATE TABLE",
    "CREATE TABLE is unsupported by this SQL driver"
  );
});

test.each([
  [
    "repeated index columns",
    () =>
      Ddl.createIndex(records, {
        columns: [records.c.slug, records.c.slug],
        name: "slug_index",
      }),
    "CREATE INDEX",
    "DDL requires at least one column and no repeated columns",
  ],
  [
    "an empty schema",
    () => Ddl.createTable(Table.fromSchema("empty", Schema.Struct({}))),
    "CREATE TABLE",
    "CREATE TABLE requires at least one column",
  ],
  [
    "an empty column name",
    () => Ddl.alterTable(records).renameColumn(records.c.slug, ""),
    "ALTER TABLE",
    "SQL identifiers must be non-empty and contain no NUL",
  ],
  [
    "mismatched foreign key columns",
    () =>
      Ddl.alterTable(records).addConstraint({
        columns: [records.c.ownerId, records.c.slug],
        kind: "foreignKey",
        name: "records_owner_fk",
        references: [owners.c.id],
      }),
    "ALTER TABLE",
    "Foreign keys must reference the same number of columns in one table",
  ],
  [
    "an aliased table",
    () =>
      // @ts-expect-error The runtime guard protects untyped consumers.
      Ddl.dropTable(alias(records, "record_alias")),
    "DROP TABLE",
    "DDL requires an unaliased table definition",
  ],
] as const)(
  "DDL rejects %s before acquiring a connection",
  (_, prepare, operation, message) => {
    const statement = prepare();

    expect(() => statement.toFragment("pg")).toThrow(TypeError);

    expectDdlError(statement, makeRejectingClient("pg"), operation, message);
  }
);

test("SQLite foreign keys match explicit ASCII schema casing to the default schema", () => {
  using database = new Database(":memory:");

  const parent = Table.fromSchema(
    { schema: "MaIn", name: "parent" },
    Schema.Struct({ id: Schema.Int }),
    { primaryKey: "id" }
  );

  const child = Table.fromSchema(
    "child",
    Schema.Struct({ parentId: Schema.Int }),
    { foreignKeys: [{ columns: ["parentId"], references: [parent.c.id] }] }
  );

  database.run("PRAGMA foreign_keys = ON");
  database.run(sqliteSql(Ddl.createTable(parent)));

  expect(() => database.run(sqliteSql(Ddl.createTable(child)))).not.toThrow();
  expect(() => database.run("INSERT INTO child VALUES (1)")).toThrow(
    /FOREIGN KEY constraint failed/u
  );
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

  const statement = Ddl.createTable(child);
  const message = "Foreign keys must reference columns from a table definition";

  expect(() => statement.toFragment("pg")).toThrow(message);
  expectDdlError(statement, makeRejectingClient("pg"), "CREATE TABLE", message);
});

test("ALTER TABLE rejects foreign keys to derived query tables", () => {
  const derivedOwners = from(owners).as("derived_owners");

  const statement = Ddl.alterTable(records).addConstraint({
    kind: "foreignKey",
    columns: [records.c.ownerId],
    name: "records_owner_fk",
    references: [derivedOwners.c.id],
  });

  const message = "Foreign keys must reference columns from a table definition";

  expect(() => statement.toFragment("pg")).toThrow(message);
  expectDdlError(statement, makeRejectingClient("pg"), "ALTER TABLE", message);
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
