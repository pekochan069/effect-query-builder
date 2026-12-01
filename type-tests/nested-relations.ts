import {
  alias,
  eq,
  from,
  isNull,
  jsonObject,
  multiset,
  select,
  Table,
  withCte,
} from "@pekochan069/effect-query-builder";
import * as pg from "@pekochan069/effect-query-builder/pg";
import * as sqlite from "@pekochan069/effect-query-builder/sqlite";
import { Schema } from "effect";
import type { Effect, Option, Types } from "effect";
import type { Statement } from "effect/sql";

const TaskId = Schema.Int.pipe(Schema.brand("TaskId"));

const users = Table.fromSchema("users", Schema.Struct({ id: Schema.Int }));

const tasks = Table.fromSchema(
  "tasks",
  Schema.Struct({
    created: Schema.DateFromString,
    id: TaskId,
    note: Schema.OptionFromNullOr(Schema.String),
    userId: Schema.Int,
  })
);

const logs = Table.fromSchema(
  "logs",
  Schema.Struct({ id: Schema.Int, taskId: Schema.Int })
);

const messages = Table.fromSchema(
  "messages",
  Schema.Struct({ body: Schema.String, logId: Schema.Int })
);

const logRows = from(logs).select({
  id: logs.c.id,
  messages: multiset(
    from(messages).select({ body: messages.c.body }),
    eq(messages.c.logId, logs.c.id)
  ),
});

const taskRows = from(tasks).select({
  created: tasks.c.created,
  id: tasks.c.id,
  logs: multiset(logRows, eq(logs.c.taskId, tasks.c.id)),
  note: tasks.c.note,
});

const correlation = eq(tasks.c.userId, users.c.id);

const query = from(users).select({
  id: users.c.id,
  latest: jsonObject(taskRows, correlation),
  tasks: multiset(taskRows, correlation),
});

interface Task {
  readonly created: Date;
  readonly id: typeof TaskId.Type;
  readonly logs: readonly {
    readonly id: number;
    readonly messages: readonly { readonly body: string }[];
  }[];
  readonly note: Option.Option<string>;
}

type Check<T extends true> = T;

export type Result = Check<
  Types.Equals<
    Effect.Success<typeof query>,
    readonly {
      readonly id: number;
      readonly latest: Task | null;
      readonly tasks: readonly Task[];
    }[]
  >
>;

const fragment = (sql: Statement.Fragment) => sql;
const derived = from(alias(query.as("base"), "derived"));
const cte = withCte("projected", query).from(({ projected }) => projected);
const scalar = select({ value: query.scalar("tasks") });
const compound = query.unionAll(query);

export const nestedRequiresExplicitDialect = () => {
  fragment(query.toFragment("sqlite"));
  fragment(derived.toFragment("pg"));
  fragment(cte.toFragment("mysql"));
  fragment(scalar.toFragment("pg"));
  fragment(compound.toFragment("sqlite"));

  // @ts-expect-error The nested SELECT requires dialect-specific JSON functions.
  fragment(query);
  // @ts-expect-error A derived source carries the dialect requirement through aliasing.
  derived.toFragment();
  // @ts-expect-error A CTE carries the dialect requirement.
  cte.toFragment();
  // @ts-expect-error A scalar expression can carry a nested SELECT.
  scalar.toFragment();
  // @ts-expect-error A compound query containing nested SELECTs requires the dialect.
  compound.toFragment();
  // @ts-expect-error A nested JSON projection is restricted to projection positions.
  from(users).where(isNull(jsonObject(taskRows, correlation)));
  // @ts-expect-error A scalar from a dialect-requiring SELECT is projection-only.
  from(users).where(isNull(query.scalar("tasks")));

  // @ts-expect-error The correlation must refer to an enclosing SELECT source.
  from(logs).select({ tasks: multiset(taskRows, correlation) });
  // @ts-expect-error The nested query's dialect constrains the enclosing SELECT.
  sqlite.from(users).select({ tasks: multiset(pg.from(tasks), correlation) });
};
