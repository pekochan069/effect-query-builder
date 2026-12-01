import { expect } from "bun:test";

import { Effect, Option, Schema } from "effect";
import { SqlClient, Statement } from "effect/sql";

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
import {
  mysql8Layer,
  postgresLayer,
  sqliteLayer,
  testDatabase,
} from "./fixtures/sql-layers.ts";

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
  ["sqlite", sqliteLayer],
  ["pg", postgresLayer],
  ["mysql", mysql8Layer],
] as const;

for (const [dialect, layer] of dialects) {
  testDatabase(
    `${dialect} runs ordered nested relations and decodes them in one statement`,
    layer,
    Effect.gen(function* nestedRelations() {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TEMPORARY TABLE eqb_projects (id INT NOT NULL)`;
      yield* sql`CREATE TEMPORARY TABLE eqb_tasks (
          id INT NOT NULL, project INT NOT NULL, priority INT NOT NULL,
          created TEXT NOT NULL, published_at TIMESTAMP NOT NULL, note TEXT, sequence_value BIGINT
        )`;
      yield* sql`CREATE TEMPORARY TABLE eqb_logs (id INT NOT NULL, task INT NOT NULL)`;
      yield* sql`CREATE TEMPORARY TABLE eqb_marks (id INT NOT NULL, log_id INT NOT NULL)`;
      yield* sql`INSERT INTO eqb_projects VALUES (2), (1)`;
      yield* sql`INSERT INTO eqb_tasks VALUES
          (11, 1, 1, '2025-01-11T00:00:00.000Z', '2025-01-11 12:34:56', 'first', NULL),
          (13, 1, 3, '2025-01-13T00:00:00.000Z', '2025-01-13 12:34:56', NULL, 9007199254740993),
          (12, 1, 2, '2025-01-12T00:00:00.000Z', '2025-01-12 12:34:56', 'second', 9007199254740992),
          (10, 1, 0, '2025-01-10T00:00:00.000Z', '2025-01-10 12:34:56', 'filtered', 9007199254740990)`;
      yield* sql`INSERT INTO eqb_logs VALUES (32, 13), (31, 13)`;
      yield* sql`INSERT INTO eqb_marks VALUES (90, 31)`;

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

      const result = yield* projectQuery
        .select({
          id: projects.c.id,
          tasks: multiset(taskQuery.limit(2), correlation),
        })
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              selects += 1;

              return statement;
            })
          )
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
        yield* projectQuery.select({
          tasks: multiset(taskQuery, correlation),
        })
      ).toEqual([{ tasks: [first, second, third] }, { tasks: [] }]);
      expect(
        yield* projectQuery.select({
          task: jsonObject(taskQuery, correlation),
        })
      ).toEqual([{ task: first }, { task: null }]);
      expect(
        yield* projectQuery.select({
          task: jsonObject(taskQuery.limit(0), correlation),
        })
      ).toEqual([{ task: null }, { task: null }]);
    })
  );
}

testDatabase(
  "PostgreSQL compares nested objects and arrays in DISTINCT and UNION",
  postgresLayer,
  Effect.gen(function* compareNested() {
    const child = select({ ready: and() });

    const projection = select({
      one: jsonObject(child),
      many: multiset(child),
    });

    expect(yield* projection.distinct().union(projection)).toEqual([
      { many: [{ ready: true }], one: { ready: true } },
    ]);
  })
);
