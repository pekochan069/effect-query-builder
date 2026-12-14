import { Database } from "bun:sqlite";
import { expect, expectTypeOf, test } from "bun:test";

import {
  Cause,
  Effect,
  Option,
  Result,
  Schema,
  SchemaTransformation,
  Stream,
} from "effect";
import { map } from "effect/Effect";
import { Reactivity } from "effect/reactivity";
import { Model } from "effect/schema";
import { SqlClient, SqlError, Statement } from "effect/sql";
import type { SqlConnection } from "effect/sql";

import {
  $notNull,
  add,
  alias,
  count,
  desc,
  eq,
  from,
  gt,
  jsonObject,
  multiset,
  raw,
  select,
  Table,
} from "../src/index.ts";

const people = Table.withNaming("snake_case").fromSchema(
  "people",
  Schema.Struct({ displayName: Schema.String, id: Schema.Int }),
  { primaryKey: "id" }
);

const posts = Table.fromSchema(
  "posts",
  Schema.Struct({
    id: Schema.NullOr(Schema.Int),
    note: Schema.OptionFromNullOr(Schema.String),
  }),
  { columns: { note: { name: "__eqb_0" } } }
);

const decodeFixtureBinds = Schema.decodeUnknownSync(
  Schema.mutable(
    Schema.Array(Schema.Union([Schema.String, Schema.Number, Schema.Null]))
  )
);

const makeClient = (
  database: Database,
  onRows?: (rows: readonly SqlConnection.Row[]) => void
) => {
  const execute = (
    text: string,
    params: readonly unknown[],
    transform: Parameters<SqlConnection.Connection["execute"]>[2]
  ) =>
    Effect.try({
      catch: (cause) =>
        new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause }) }),
      try: () => {
        const binds = decodeFixtureBinds(params);

        const rows = database
          .query<SqlConnection.Row, typeof binds>(text)
          .all(...binds);

        onRows?.(rows);

        return transform === undefined ? rows : transform(rows);
      },
    });

  const executeValues: SqlConnection.Connection["executeValues"] = (
    text,
    params
  ) =>
    map(execute(text, params, undefined), (rows) =>
      rows.map((row) => Object.values(row))
    );

  return Effect.runSync(
    SqlClient.make({
      acquirer: Effect.succeed({
        execute,
        executeRaw: (text, params) => execute(text, params, undefined),
        executeStream: (text, params, transform) =>
          Stream.unwrap(
            map(execute(text, params, transform), Stream.fromIterable)
          ),
        executeUnprepared: execute,
        executeValues,
        executeValuesUnprepared: executeValues,
      }),
      compiler: Statement.makeCompilerSqlite((name) => `driver_${name}`),
      driver: "sqlite-bun",
      spanAttributes: [],
      transformRows: Statement.defaultTransforms((name) => `driver_${name}`)
        .array,
    }).pipe(Effect.provide(Reactivity.layer))
  );
};

const fixture = (
  database: Database,
  onRows?: (rows: readonly SqlConnection.Row[]) => void
) => {
  database.run(
    "CREATE TABLE people (display_name TEXT NOT NULL, id INTEGER PRIMARY KEY)"
  );
  database.run("CREATE TABLE posts (id INTEGER, __eqb_0 TEXT)");
  database.run("INSERT INTO people VALUES ('Ada', 1), ('Lin', 2)");
  database.run("INSERT INTO posts VALUES (NULL, NULL), (42, 'note')");

  return makeClient(database, onRows);
};

test("compiles table shorthand with physical names and independent aliases", () => {
  expect(from(people).compile("pg")).toEqual({
    params: [],
    sql: 'SELECT "people"."display_name" AS "__eqb_0", "people"."id" AS "__eqb_1" FROM "people"',
  });
});

test("decodes colliding joined columns and distinguishes an all-null row from an unmatched row", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);

  const query = from(people)
    .leftJoin(posts, (scope) => eq(scope.people.c.id, 1))
    .select((scope) => ({
      note: scope.posts.c.note,
      person: scope.people,
      post: scope.posts,
    }))
    .orderBy(people.c.id, posts.c.id);

  expectTypeOf<Effect.Success<typeof query>>().toEqualTypeOf<
    readonly {
      readonly note: Option.Option<string> | null;
      readonly person: { readonly displayName: string; readonly id: number };
      readonly post: {
        readonly id: number | null;
        readonly note: Option.Option<string>;
      } | null;
    }[]
  >();

  const rows = Effect.runSync(
    Effect.gen(function* rows() {
      return yield* query;
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
  );

  expect(rows).toEqual([
    {
      note: Option.none(),
      person: { displayName: "Ada", id: 1 },
      post: { id: null, note: Option.none() },
    },
    {
      note: Option.some("note"),
      person: { displayName: "Ada", id: 1 },
      post: { id: 42, note: Option.some("note") },
    },
    { note: null, person: { displayName: "Lin", id: 2 }, post: null },
  ]);
});

test("reuses filters via pipe while preserving a base query and accepting raw SQL fragments", () => {
  using database = new Database(":memory:");
  const sql = fixture(database).withoutTransforms();
  const base = select(people);

  const query = base.pipe((queryBuilder) =>
    queryBuilder
      .$if(true, (q) => q.where(sql`"people"."id" > ${0}`))
      .when(false, (q) => q.where(eq(people.c.id, 0)))
      .where((scope) => gt(scope.people.c.id, 1))
      .orderBy(desc(people.c.id))
      .limit(2)
      .offset(0)
      .distinct()
  );

  expectTypeOf<typeof query>().toEqualTypeOf<typeof base>();
  expect(base.compile("sqlite").params).toEqual([]);
  expect(query.compile("sqlite").params).toEqual([0, 1]);
  expect(
    sql`SELECT "__eqb_1" AS id FROM (${query}) WHERE "__eqb_1" < ${3}`.compile()
  ).toEqual([
    'SELECT "__eqb_1" AS id FROM (SELECT DISTINCT "people"."display_name" AS "__eqb_0", "people"."id" AS "__eqb_1" FROM "people" WHERE (("people"."id" > ?) AND ("people"."id" > ?)) ORDER BY "people"."id" DESC LIMIT 2 OFFSET 0) WHERE "__eqb_1" < ?',
    [0, 1, 3],
  ]);
  expect(Effect.runSync(sql`SELECT "__eqb_1" AS id FROM (${query})`)).toEqual([
    { id: 2 },
  ]);
});

test("preserves matches and raw columns when the physical table has an unmodeled alias", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);
  database.run("CREATE TABLE notes (body TEXT, __eqb_0 TEXT)");
  database.run("INSERT INTO notes VALUES (NULL, NULL)");

  const notes = alias(
    Table.fromSchema(
      "notes",
      Schema.Struct({ body: Schema.OptionFromNullOr(Schema.String) })
    ),
    "__EQB_PRESENCE_0"
  );

  const query = from(people)
    .leftJoin(notes, eq(people.c.id, 1))
    .where(sql`"__EQB_PRESENCE_0"."__eqb_0" IS NULL`)
    .select({ id: people.c.id, note: notes });

  const rows = Effect.runSync(
    query
      .orderBy(people.c.id)
      .pipe(Effect.provideService(SqlClient.SqlClient, sql))
  );

  expect(rows).toEqual([
    { id: 1, note: { body: Option.none() } },
    { id: 2, note: null },
  ]);
});

test("decodes a matched row whose SQLite text primary key is null", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);
  database.run("CREATE TABLE files (code TEXT PRIMARY KEY, title TEXT)");
  database.run("INSERT INTO files VALUES (NULL, 'readme')");

  const files = Table.fromSchema(
    "files",
    Schema.Struct({
      code: Schema.String,
      title: Schema.OptionFromNullOr(Schema.String),
    }),
    { primaryKey: "code" }
  );

  const query = from(people)
    .leftJoin(files, eq(people.c.id, 1))
    .select({ id: people.c.id, title: files.c.title })
    .orderBy(people.c.id);

  expect(
    Effect.runSync(query.pipe(Effect.provideService(SqlClient.SqlClient, sql)))
  ).toEqual([
    { id: 1, title: Option.some("readme") },
    { id: 2, title: null },
  ]);
});

test("deduplicates matched and unmatched SQL NULL for a null-preserving scalar", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);
  database.run("CREATE TABLE notes (body TEXT)");
  database.run("INSERT INTO notes VALUES (NULL)");

  const notes = Table.fromSchema(
    "notes",
    Schema.Struct({ body: Schema.NullOr(Schema.String) })
  );

  const query = from(people)
    .leftJoin(notes, eq(people.c.id, 1))
    .select({ body: notes.c.body })
    .distinct();

  expect(
    Effect.runSync(query.pipe(Effect.provideService(SqlClient.SqlClient, sql)))
  ).toEqual([{ body: null }]);
});

test("rejects enumerable symbol projection keys", () => {
  const projection = Object.defineProperty(
    { id: people.c.id },
    Symbol("extra"),
    { enumerable: true, value: people.c.displayName }
  );

  expect(() => from(people).select(projection)).toThrow(
    "SELECT projection keys cannot be symbols"
  );
});

test("requires an explicit dialect for a dotted physical identifier in a template", () => {
  using database = new Database(":memory:");
  const sql = fixture(database).withoutTransforms();
  database.run('CREATE TABLE "notes.v1" (id INTEGER)');
  database.run('INSERT INTO "notes.v1" VALUES (1)');

  const notes = Table.fromSchema("notes.v1", Schema.Struct({ id: Schema.Int }));
  const query = from(notes);

  expect(() => sql`SELECT * FROM (${query})`).toThrow(
    "Use toFragment(dialect) for SQL identifiers containing dots"
  );
  expect(
    Effect.runSync(sql`SELECT * FROM (${query.toFragment("sqlite")})`)
  ).toEqual([{ __eqb_0: 1 }]);
});

test("keeps physical identifiers when a template client transforms names", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);
  const query = from(people).where(eq(people.c.id, 2));

  expect(
    Effect.runSync(
      Effect.result(sql`SELECT * FROM (${query.toFragment("sqlite")})`)
    )
  ).toEqual(Result.succeed([{ driver___eqb_0: "Lin", driver___eqb_1: 2 }]));
});

test("supports cardinality, streaming, and native schema errors", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);
  const base = from(people).select({ id: people.c.id }).orderBy(people.c.id);
  const empty = base.where(eq(people.c.id, 0));
  const invalid = select({ id: raw(Schema.Int, sql`'not-an-int'`) });

  const results = Effect.runSync(
    Effect.gen(function* results() {
      return {
        first: yield* base.findOne(),
        maybe: yield* empty.findOneOption(),
        nonEmpty: yield* base.findNonEmpty(),
        oneError: yield* Effect.flip(empty.findOne()),
        rowError: yield* Effect.flip(invalid.findOne()),
        rowsError: yield* Effect.flip(empty.findNonEmpty()),
        stream: yield* Stream.runCollect(base.stream()),
      };
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
  );

  expect(results.first).toEqual({ id: 1 });
  expect(results.maybe).toEqual(Option.none());
  expect(results.nonEmpty).toEqual([{ id: 1 }, { id: 2 }]);
  expect(results.oneError).toBeInstanceOf(Cause.NoSuchElementError);
  expect(results.rowError._tag).toEqual("SchemaError");
  expect(results.rowsError).toBeInstanceOf(Cause.NoSuchElementError);
  expect(results.stream).toEqual([{ id: 1 }, { id: 2 }]);
});

test("caps first-row reads at the database and preserves the original query", () => {
  using database = new Database(":memory:");
  const rowCounts: number[] = [];

  const sql = fixture(database, (rows) => {
    rowCounts.push(rows.length);
  });

  database.run("INSERT INTO people VALUES ('Mae', 3)");

  const base = from(people).select({ id: people.c.id });
  const ordered = base.orderBy(desc(people.c.id));
  const window = ordered.offset(1).limit(2);

  const compound = base
    .where(eq(people.c.id, 1))
    .unionAll(base.where(eq(people.c.id, 1)));

  const results = Effect.runSync(
    Effect.gen(function* results() {
      return {
        ordered: yield* ordered,
        first: yield* ordered.findOne(),
        windowFirst: yield* window.findOneOption(),
        window: yield* window,
        empty: yield* ordered.limit(0).findOneOption(),
        compoundFirst: yield* compound.findOne(),
        compound: yield* compound,
      };
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
  );

  expect(results).toEqual({
    ordered: [{ id: 3 }, { id: 2 }, { id: 1 }],
    first: { id: 3 },
    windowFirst: Option.some({ id: 2 }),
    window: [{ id: 2 }, { id: 1 }],
    empty: Option.none(),
    compoundFirst: { id: 1 },
    compound: [{ id: 1 }, { id: 1 }],
  });
  expect(rowCounts).toEqual([3, 1, 1, 2, 0, 1, 2]);
  expect(() =>
    Effect.runSync(
      ordered
        .limit(2.5)
        .findOne()
        .pipe(Effect.provideService(SqlClient.SqlClient, sql))
    )
  ).toThrow("LIMIT must be a non-negative safe integer");
});

test("tracks alias scope and nullability across right and full joins", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);
  const prior = alias(people, "prior");

  const first = from(people)
    .innerJoin(prior, (scope) => eq(scope.people.c.id, scope.prior.c.id))
    .select(({ people: active, prior: previous }) => ({
      id: active.c.id,
      same: previous.c.id,
    }));

  const right = first.rightJoin(posts, (scope) =>
    eq(scope.people.c.id, scope.posts.c.id)
  );

  const full = first.fullJoin(posts, (scope) =>
    eq(scope.people.c.id, scope.posts.c.id)
  );

  expectTypeOf<Effect.Success<typeof right>>().toEqualTypeOf<
    readonly { readonly id: number | null; readonly same: number | null }[]
  >();
  expectTypeOf<Parameters<typeof full.compile>[0]>().toEqualTypeOf<
    "pg" | "sqlite"
  >();

  expect(
    Effect.runSync(right.pipe(Effect.provideService(SqlClient.SqlClient, sql)))
  ).toEqual([
    { id: null, same: null },
    { id: null, same: null },
  ]);
  expect(full.compile("sqlite").sql).toContain("FULL OUTER JOIN");
  expect(from(people).crossJoin(posts).compile("pg").sql).toContain(
    "CROSS JOIN"
  );
});

test("narrows matched RIGHT JOIN rows and preserves absent rows and expressions", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);
  database.run("INSERT INTO posts VALUES (1, 'match')");
  const run = Effect.provideService(SqlClient.SqlClient, sql);

  const right = from(people)
    .rightJoin(posts, eq(people.c.id, posts.c.id))
    .orderBy(posts.c.id)
    .$narrow<{ readonly id: 1 }>();

  expectTypeOf<Effect.Success<typeof right>>().toEqualTypeOf<
    readonly ({ readonly displayName: string; readonly id: 1 } | null)[]
  >();
  expect(Effect.runSync(right.pipe(run))).toEqual([
    null,
    { displayName: "Ada", id: 1 },
    null,
  ]);

  const full = from(people)
    .fullJoin(posts, eq(people.c.id, posts.c.id))
    .select({
      person: people,
      note: posts.c.note,
      nextId: add(people.c.id, 1),
    })
    .orderBy(people.c.id, posts.c.id);

  expectTypeOf<Effect.Success<typeof full>[number]["nextId"]>().toEqualTypeOf<
    number | null
  >();
  expect(Effect.runSync(full.pipe(run, Effect.result))).toEqual(
    Result.succeed([
      { person: null, note: Option.none(), nextId: null },
      { person: null, note: Option.some("note"), nextId: null },
      {
        person: { displayName: "Ada", id: 1 },
        note: Option.some("match"),
        nextId: 2,
      },
      { person: { displayName: "Lin", id: 2 }, note: null, nextId: 3 },
    ])
  );
});

test("selects and decodes Table.fromModel rows", () => {
  class Person extends Model.Class<Person>("Person")({
    id: Schema.Int,
    displayName: Schema.String,
    note: Model.FieldOption(Schema.String),
  }) {}

  using database = new Database(":memory:");
  const sql = fixture(database);
  database.run("ALTER TABLE people ADD COLUMN note TEXT");

  const modelPeople = Table.fromModel("people", Person, {
    naming: "snake_case",
  });

  const person = Effect.runSync(
    from(modelPeople)
      .where(eq(modelPeople.c.id, 1))
      .findOne()
      .pipe(Effect.provideService(SqlClient.SqlClient, sql))
  );

  expect(person).toBeInstanceOf(Person);
  expect(person).toMatchObject({
    id: 1,
    displayName: "Ada",
    note: Option.none(),
  });
});

test("rejects SELECT source names that differ only in case", () => {
  const person = alias(people, "person");
  const conflict = alias(posts, "PERSON");

  expect(() => from(person).crossJoin(conflict)).toThrow(
    "Duplicate SELECT source name: PERSON"
  );
  expect(() => from(conflict).crossJoin(person)).toThrow(
    "Duplicate SELECT source name: person"
  );
});

test("rejects a correlated reference shadowed by a differently cased source", () => {
  const person = alias(people, "person");
  const conflict = alias(posts, "PERSON");
  const child = from(conflict).select({ id: conflict.c.id });

  expect(() => multiset(child, eq(conflict.c.id, person.c.id))).toThrow(
    "Column person.id is shadowed by a nested SELECT source"
  );
});

test("rejects references outside the runtime query scope", () => {
  const query = from(people);

  expect(() =>
    // @ts-expect-error The runtime guard protects untyped consumers.
    query.where(eq(posts.c.id, 1))
  ).toThrow("Column posts.id is outside the SELECT scope");
});

test("reports an unsupported SQL driver before acquiring a connection", () => {
  const sql = Effect.runSync(
    SqlClient.make({
      acquirer: Effect.die("Unexpected connection acquisition"),
      compiler: Statement.makeCompiler({
        dialect: "mssql",
        onCustom: () => ["", []],
        onIdentifier: Statement.defaultEscape('"'),
        onRecordUpdate: () => ["", []],
        placeholder: () => "?",
      }),
      driver: "mssql-test",
      spanAttributes: [],
    }).pipe(Effect.provide(Reactivity.layer))
  );

  const result = Effect.runSync(
    from(people)
      .findOneOption()
      .pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.result)
  );

  expect(result).toMatchObject({
    failure: {
      _tag: "SqlError",
      reason: { message: "SELECT is unsupported by this SQL driver" },
    },
  });
});

test("groups, applies HAVING, and asserts the selected type", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);

  database.run("INSERT INTO people VALUES ('Ada', 3)");

  const query = select({ name: people.c.displayName, records: count() })
    .from(people)
    .groupBy((scope) => scope.people.c.displayName)
    .having((scope) => gt(count(scope.people.c.id), 1))
    .orderBy(people.c.displayName)
    .$assertType<{ readonly name: string; readonly records: number }>();

  expect(
    Effect.runSync(query.pipe(Effect.provideService(SqlClient.SqlClient, sql)))
  ).toEqual([{ name: "Ada", records: 2 }]);
});

test("loads ordered limited children and optional objects in one SQLite statement", () => {
  using database = new Database(":memory:");
  let statements = 0;

  const sql = fixture(database, () => {
    statements += 1;
  });

  database.run(`CREATE TABLE entries (
    id INTEGER NOT NULL, personId INTEGER NOT NULL, position INTEGER NOT NULL,
    published TEXT NOT NULL, note TEXT
  )`);
  database.run(`INSERT INTO entries VALUES
    (10, 1, 10, '2026-01-01T00:00:00Z', 'first'),
    (12, 1, 30, '2026-01-03T00:00:00Z', NULL),
    (11, 1, 20, '2026-01-02T00:00:00Z', 'middle'),
    (13, 2, 100, '2026-01-04T00:00:00Z', 'other')`);

  const EntryId = Schema.Int.pipe(Schema.brand("EntryId"));

  const entries = Table.fromSchema(
    "entries",
    Schema.Struct({
      id: EntryId,
      note: Schema.OptionFromNullOr(Schema.String),
      personId: Schema.Int,
      position: Schema.Int,
      published: Schema.DateFromString,
    })
  );

  const correlation = eq(entries.c.personId, people.c.id);

  const ordered = from(entries)
    .where(gt(entries.c.id, 9))
    .select({
      id: entries.c.id,
      note: entries.c.note,
      published: entries.c.published,
    })
    .orderBy(desc(entries.c.position));

  const query = from(people)
    .select({
      entries: multiset(ordered.limit(2), correlation),
      latest: jsonObject(ordered, correlation),
      missing: jsonObject(ordered.limit(0), correlation),
      person: people.c.id,
    })
    .orderBy(people.c.id);

  const result = Effect.runSync(
    Effect.provideService(query, SqlClient.SqlClient, sql)
  );

  const newest = {
    id: EntryId.make(12),
    note: Option.none(),
    published: new Date("2026-01-03T00:00:00Z"),
  };

  const middle = {
    id: EntryId.make(11),
    note: Option.some("middle"),
    published: new Date("2026-01-02T00:00:00Z"),
  };

  const other = {
    id: EntryId.make(13),
    note: Option.some("other"),
    published: new Date("2026-01-04T00:00:00Z"),
  };

  expect(result).toEqual([
    { entries: [newest, middle], latest: newest, missing: null, person: 1 },
    { entries: [other], latest: other, missing: null, person: 2 },
  ]);
  expect(statements).toBe(1);
});

test("decodes driver-native dates through a nested projection", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);

  database.run("CREATE TABLE schedules (start TEXT, finish TEXT)");
  database.run(
    "INSERT INTO schedules VALUES ('2026-05-03 04:00:00.000000', NULL)"
  );

  const schedules = Table.fromSchema(
    "schedules",
    Schema.Struct({
      finish: Schema.OptionFromNullOr(Schema.Date),
      start: Schema.Date,
    })
  );

  const date = Effect.runSync(
    Effect.provideService(
      Effect.result(select({ schedules: multiset(from(schedules)) })),
      SqlClient.SqlClient,
      sql
    )
  );

  expect(date).toEqual(
    Result.succeed([
      {
        schedules: [
          { finish: Option.none(), start: new Date("2026-05-03T04:00:00Z") },
        ],
      },
    ])
  );
});

test("decodes exact signed bigints through nested SQLite projections", () => {
  using database = new Database(":memory:");
  const sql = makeClient(database);

  database.run("CREATE TABLE balances (amount INTEGER, rank INTEGER NOT NULL)");
  database.run("INSERT INTO balances VALUES (-9007199254740993, 1), (NULL, 2)");

  const Amount = Schema.BigInt.pipe(Schema.brand("Amount"));

  const balances = Table.fromSchema(
    "balances",
    Schema.Struct({
      amount: Schema.OptionFromNullOr(Amount),
      rank: Schema.Int,
    })
  );

  const query = select({
    balances: multiset(from(balances).orderBy(balances.c.rank)),
  });

  const result = Effect.runSync(
    Effect.provideService(Effect.result(query), SqlClient.SqlClient, sql)
  );

  expect(result).toEqual(
    Result.succeed([
      {
        balances: [
          {
            amount: Option.some(Amount.make(-9_007_199_254_740_993n)),
            rank: 1,
          },
          { amount: Option.none(), rank: 2 },
        ],
      },
    ])
  );
});

test("reports a typed SchemaError for invalid nested rows", () => {
  using database = new Database(":memory:");
  const sql = makeClient(database);

  database.run("CREATE TABLE revisions (revision INTEGER)");
  database.run("INSERT INTO revisions VALUES ('invalid')");

  const revisions = Table.fromSchema(
    "revisions",
    Schema.Struct({ revision: Schema.Int })
  );

  const query = select({ revisions: multiset(from(revisions)) });

  const result = Effect.runSync(
    Effect.provideService(Effect.result(query), SqlClient.SqlClient, sql)
  );

  expect(result).toMatchObject({ failure: { _tag: "SchemaError" } });
});

test("$notNull rejects SQL NULL before a nullable decoder can map it to None", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);
  const query = from(posts).select({ note: $notNull(posts.c.note) });

  expect(query.compile("sqlite")).toEqual(
    from(posts).select({ note: posts.c.note }).compile("sqlite")
  );
  expect(
    Effect.runSync(
      Effect.provideService(
        query.where(eq(posts.c.id, 42)),
        SqlClient.SqlClient,
        sql
      )
    )
  ).toEqual([{ note: Option.some("note") }]);
  expect(
    Effect.runSync(
      Effect.provideService(Effect.result(query), SqlClient.SqlClient, sql)
    )
  ).toMatchObject({ failure: { _tag: "SchemaError" } });
});

test("$notNull preserves left join SQL and rejects unmatched derived columns", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);
  const authors = from(people).select({ id: people.c.id }).as("authors");
  const joined = from(posts).leftJoin(authors, eq(posts.c.id, authors.c.id));
  const query = joined.select({ id: $notNull(authors.c.id) });

  expect(query.compile("sqlite")).toEqual(
    joined.select({ id: authors.c.id }).compile("sqlite")
  );
  expect(
    Effect.runSync(
      Effect.provideService(Effect.result(query), SqlClient.SqlClient, sql)
    )
  ).toMatchObject({ failure: { _tag: "SchemaError" } });
});

test("a later left join permits a missing row from an asserted projection", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);
  database.run("INSERT INTO posts VALUES (1, NULL)");

  const ids = from(posts)
    .select({ id: $notNull(posts.c.id) })
    .as("ids");

  const query = from(people)
    .leftJoin(ids, eq(people.c.id, ids.c.id))
    .select({ id: ids.c.id })
    .orderBy(people.c.id);

  expect(
    Effect.runSync(Effect.provideService(query, SqlClient.SqlClient, sql))
  ).toEqual([{ id: 1 }, { id: null }]);
});

test("UNION ALL rejects mismatched $notNull assertions through derived fields", () => {
  const plain = from(posts).select({ note: posts.c.note });
  const asserted = from(posts).select({ note: $notNull(posts.c.note) });
  const derived = asserted.as("derived");
  const forwarded = from(derived).select({ note: derived.c.note });

  const plainDerived = plain.as("plain");

  const directlyAsserted = from(plainDerived).select({
    note: $notNull(plainDerived.c.note),
  });

  const message =
    "Set operation operands must have compatible encoded projections";

  expect(() => plain.unionAll(asserted).compile("sqlite")).toThrow(message);
  expect(() => plain.unionAll(forwarded).compile("sqlite")).toThrow(message);
  expect(() => plain.unionAll(directlyAsserted).compile("sqlite")).toThrow(
    message
  );
});

test("$notNull rejects a non-null string decoded to null", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);

  const names = Table.fromSchema(
    "people",
    Schema.Struct({
      display_name: Schema.String.pipe(
        Schema.decodeTo(
          Schema.Null,
          SchemaTransformation.transform({
            decode: () => null,
            encode: () => "",
          })
        )
      ),
    })
  );

  const query = from(names).select({ value: $notNull(names.c.display_name) });

  expect(
    Effect.runSync(
      Effect.provideService(Effect.result(query), SqlClient.SqlClient, sql)
    )
  ).toMatchObject({ failure: { _tag: "SchemaError" } });
});

test("UNION ALL accepts matching $notNull assertions on decoded outer join columns", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);
  database.run("INSERT INTO posts VALUES (1, 'match')");

  const joined = from(people)
    .leftJoin(posts, eq(people.c.id, posts.c.id))
    .where(eq(people.c.id, 1))
    .select({ note: $notNull(posts.c.note) });

  const direct = from(posts)
    .where(eq(posts.c.id, 42))
    .select({ note: $notNull(posts.c.note) });

  expect(
    Effect.runSync(
      Effect.provideService(joined.unionAll(direct), SqlClient.SqlClient, sql)
    )
  ).toEqual([{ note: Option.some("match") }, { note: Option.some("note") }]);
  expect(
    Effect.runSync(
      Effect.provideService(direct.unionAll(joined), SqlClient.SqlClient, sql)
    )
  ).toEqual([{ note: Option.some("note") }, { note: Option.some("match") }]);
});

test("UNION ALL accepts matching $notNull assertions on non-null outer join columns", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);
  database.run("INSERT INTO posts VALUES (1, 'match')");

  const joined = from(posts)
    .leftJoin(people, eq(people.c.id, posts.c.id))
    .where(eq(posts.c.id, 1))
    .select({ id: $notNull(people.c.id) });

  const direct = from(people)
    .where(eq(people.c.id, 2))
    .select({ id: $notNull(people.c.id) });

  expect(
    Effect.runSync(
      Effect.provideService(joined.unionAll(direct), SqlClient.SqlClient, sql)
    )
  ).toEqual([{ id: 1 }, { id: 2 }]);
  expect(
    Effect.runSync(
      Effect.provideService(direct.unionAll(joined), SqlClient.SqlClient, sql)
    )
  ).toEqual([{ id: 2 }, { id: 1 }]);
});

test("UNION ALL aligns asserted non-null outer join columns with asserted nullable columns", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);
  database.run("INSERT INTO posts VALUES (1, 'match')");

  const joined = from(posts)
    .leftJoin(people, eq(people.c.id, posts.c.id))
    .where(eq(posts.c.id, 1))
    .select({ id: $notNull(people.c.id) });

  const direct = from(posts)
    .where(eq(posts.c.id, 42))
    .select({ id: $notNull(posts.c.id) });

  expect(
    Effect.runSync(
      Effect.provideService(joined.unionAll(direct), SqlClient.SqlClient, sql)
    )
  ).toEqual([{ id: 1 }, { id: 42 }]);
  expect(
    Effect.runSync(
      Effect.provideService(direct.unionAll(joined), SqlClient.SqlClient, sql)
    )
  ).toEqual([{ id: 42 }, { id: 1 }]);
});

test("UNION ALL aligns shared and inherited markers covered by assertions", () => {
  using database = new Database(":memory:");
  const sql = fixture(database);
  database.run("INSERT INTO posts VALUES (1, 'match')");

  const fields = {
    displayName: $notNull(people.c.displayName),
    id: $notNull(people.c.id),
  };

  const joined = from(posts).leftJoin(people, eq(people.c.id, posts.c.id));
  const derived = joined.select({ id: people.c.id }).as("derived");
  const shared = joined.where(eq(posts.c.id, 1)).select(fields);
  const direct = from(people).where(eq(people.c.id, 2)).select(fields);
  const ada = { displayName: "Ada", id: 1 };
  const lin = { displayName: "Lin", id: 2 };

  expect(
    Effect.runSync(
      Effect.provideService(shared.unionAll(direct), SqlClient.SqlClient, sql)
    )
  ).toEqual([ada, lin]);
  expect(
    Effect.runSync(
      Effect.provideService(direct.unionAll(shared), SqlClient.SqlClient, sql)
    )
  ).toEqual([lin, ada]);

  const multiple = from(people)
    .leftJoin(derived, eq(people.c.id, derived.c.id))
    .where(eq(people.c.id, 1))
    .select({ id: $notNull(derived.c.id) });

  const single = from(people)
    .where(eq(people.c.id, 2))
    .select({ id: fields.id });

  expect(
    Effect.runSync(
      Effect.provideService(multiple.unionAll(single), SqlClient.SqlClient, sql)
    )
  ).toEqual([{ id: 1 }, { id: 2 }]);
  expect(
    Effect.runSync(
      Effect.provideService(single.unionAll(multiple), SqlClient.SqlClient, sql)
    )
  ).toEqual([{ id: 2 }, { id: 1 }]);
});

test("UNION ALL rejects mismatched assertions inside nested JSON projections", () => {
  const plain = from(posts).select({ note: posts.c.note });
  const asserted = from(posts).select({ note: $notNull(posts.c.note) });
  const rows = select({ rows: multiset(plain) });
  const assertedRows = select({ rows: multiset(asserted) });

  const message =
    "Set operation operands must have compatible encoded projections";

  expect(() => rows.unionAll(assertedRows).compile("sqlite")).toThrow(message);
  expect(() =>
    select({ row: jsonObject(asserted) })
      .unionAll(select({ row: jsonObject(plain) }))
      .compile("sqlite")
  ).toThrow(message);
  expect(() =>
    select({ row: jsonObject(rows) })
      .unionAll(select({ row: jsonObject(assertedRows) }))
      .compile("sqlite")
  ).toThrow(message);
});
