import { expect, test } from "bun:test";

import { SQL } from "bun";
import { Effect, Option, Schema, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, SqlError, Statement } from "effect/sql";
import type { SqlConnection } from "effect/sql";

import {
  and,
  asc,
  desc,
  eq,
  from,
  gt,
  jsonObject,
  multiset,
  select,
  Table,
} from "../src/index.ts";
import type { SelectDialect } from "../src/index.ts";

const tryQuery = <A>(query: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) =>
      new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause }) }),
    try: query,
  });

const unsupported = (): never => {
  throw new Error("Only select statements are compiled by this fixture");
};

const makeClient = (
  connection: SQL,
  dialect: SelectDialect,
  onSelect: () => void
) => {
  const run = async (sql: string, params: readonly unknown[]) =>
    await connection.unsafe<readonly SqlConnection.Row[]>(sql, [...params]);

  const execute: SqlConnection.Connection["execute"] = (
    sql,
    params,
    transform
  ) =>
    tryQuery(async () => {
      onSelect();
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

const projects = Table.fromSchema(
  "eqb_projects",
  Schema.Struct({ id: Schema.Int })
);

const TaskId = Schema.Int.pipe(Schema.brand("TaskId"));

const Sequence = Schema.BigInt.pipe(Schema.brand("Sequence"));

const tasks = Table.fromSchema(
  "eqb_tasks",
  Schema.Struct({
    created: Schema.DateFromString,
    id: TaskId,
    published_at: Schema.Date,
    sequence_value: Schema.optional(Schema.NullOr(Sequence)),
    note: Schema.OptionFromNullOr(Schema.String),
    project: Schema.Int,
    priority: Schema.Int,
  })
);

const logs = Table.fromSchema(
  "eqb_logs",
  Schema.Struct({ id: Schema.Int, task: Schema.Int })
);

const marks = Table.fromSchema(
  "eqb_marks",
  Schema.Struct({ id: Schema.Int, log_id: Schema.Int })
);

const dialects = [
  ["sqlite", ":memory:"],
  ["pg", process.env.EQB_TEST_POSTGRES_URL],
  ["mysql", process.env.EQB_TEST_MYSQL_URL],
] as const;

for (const [dialect, url] of dialects) {
  test.skipIf(url === undefined)(
    `${dialect} runs ordered nested relations and decodes them in one statement`,
    async () => {
      const pool = new SQL(url ?? ":memory:");

      try {
        using connection =
          dialect === "sqlite" ? undefined : await pool.reserve();

        const database = connection ?? pool;
        await database`CREATE TEMPORARY TABLE eqb_projects (id INT NOT NULL)`;
        await database`CREATE TEMPORARY TABLE eqb_tasks (
          id INT NOT NULL, project INT NOT NULL, priority INT NOT NULL,
          created TEXT NOT NULL, published_at TIMESTAMP NOT NULL, note TEXT, sequence_value BIGINT
        )`;
        await database`CREATE TEMPORARY TABLE eqb_logs (id INT NOT NULL, task INT NOT NULL)`;
        await database`CREATE TEMPORARY TABLE eqb_marks (id INT NOT NULL, log_id INT NOT NULL)`;
        await database`INSERT INTO eqb_projects VALUES (2), (1)`;
        await database`INSERT INTO eqb_tasks VALUES
          (11, 1, 1, '2025-01-11T00:00:00.000Z', '2025-01-11 12:34:56', 'first', NULL),
          (13, 1, 3, '2025-01-13T00:00:00.000Z', '2025-01-13 12:34:56', NULL, 9007199254740993),
          (12, 1, 2, '2025-01-12T00:00:00.000Z', '2025-01-12 12:34:56', 'second', 9007199254740992),
          (10, 1, 0, '2025-01-10T00:00:00.000Z', '2025-01-10 12:34:56', 'filtered', 9007199254740990)`;
        await database`INSERT INTO eqb_logs VALUES (32, 13), (31, 13)`;
        await database`INSERT INTO eqb_marks VALUES (90, 31)`;

        const taskQuery = from(tasks)
          .where(gt(tasks.c.priority, 0))
          .orderBy(desc(tasks.c.priority))
          .select({
            created: tasks.c.created,
            id: tasks.c.id,
            logs: multiset(
              from(logs)
                .orderBy(asc(logs.c.id))
                .select({
                  id: logs.c.id,
                  marks: multiset(
                    from(marks).select({ id: marks.c.id }),
                    eq(marks.c.log_id, logs.c.id)
                  ),
                }),
              eq(logs.c.task, tasks.c.id)
            ),
            publishedAt: tasks.c.published_at,
            sequence: tasks.c.sequence_value,
            note: tasks.c.note,
          });

        const correlation = eq(tasks.c.project, projects.c.id);
        const projectQuery = from(projects).orderBy(asc(projects.c.id));
        let selects = 0;

        const client = makeClient(database, dialect, () => {
          selects += 1;
        });

        const run = Effect.runPromiseWith(SqlClient.SqlClient.context(client));

        const result = await run(
          projectQuery.select({
            id: projects.c.id,
            tasks: multiset(taskQuery.limit(2), correlation),
          })
        );

        const first = {
          created: new Date("2025-01-13T00:00:00.000Z"),
          id: TaskId.make(13),
          publishedAt: new Date("2025-01-13T12:34:56Z"),
          sequence: Sequence.make(9_007_199_254_740_993n),
          logs: [
            { id: 31, marks: [{ id: 90 }] },
            { id: 32, marks: [] },
          ],
          note: Option.none(),
        };

        const second = {
          created: new Date("2025-01-12T00:00:00.000Z"),
          id: TaskId.make(12),
          publishedAt: new Date("2025-01-12T12:34:56Z"),
          sequence: Sequence.make(9_007_199_254_740_992n),
          logs: [],
          note: Option.some("second"),
        };

        const third = {
          created: new Date("2025-01-11T00:00:00.000Z"),
          id: TaskId.make(11),
          publishedAt: new Date("2025-01-11T12:34:56Z"),
          sequence: null,
          logs: [],
          note: Option.some("first"),
        };

        expect(result).toEqual([
          { id: 1, tasks: [first, second] },
          { id: 2, tasks: [] },
        ]);
        expect(selects).toBe(1);
        expect(
          await run(
            projectQuery.select({ tasks: multiset(taskQuery, correlation) })
          )
        ).toEqual([{ tasks: [first, second, third] }, { tasks: [] }]);
        expect(
          await run(
            projectQuery.select({ task: jsonObject(taskQuery, correlation) })
          )
        ).toEqual([{ task: first }, { task: null }]);
        expect(
          await run(
            projectQuery.select({
              task: jsonObject(taskQuery.limit(0), correlation),
            })
          )
        ).toEqual([{ task: null }, { task: null }]);
      } finally {
        await pool.close();
      }
    }
  );
}

const postgresUrl = process.env.EQB_TEST_POSTGRES_URL;

test.skipIf(postgresUrl === undefined)(
  "PostgreSQL compares nested objects and arrays in DISTINCT and UNION",
  async () => {
    const database = new SQL(postgresUrl ?? ":memory:");

    try {
      const client = makeClient(database, "pg", () => {});

      const child = select({ ready: and() });

      const projection = select({
        one: jsonObject(child),
        many: multiset(child),
      });

      const result = await Effect.runPromise(
        projection
          .distinct()
          .union(projection)
          .pipe(Effect.provideService(SqlClient.SqlClient, client))
      );

      expect(result).toEqual([
        { many: [{ ready: true }], one: { ready: true } },
      ]);
    } finally {
      await database.close();
    }
  }
);
