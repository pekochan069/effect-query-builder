const groups = [
  "accounting",
  "engineering",
  "marketing",
  "operations",
  "support",
];

const levels = ["projects", "tasks", "events", "details"];

const relations = (group: string, level: string) => {
  const table = `${group}_${level}`;

  return {
    table,
    owners: `${table}_owners`,
    rankings: `${table}_rankings`,
    states: `${table}_states`,
    tags: `${table}_tags`,
  };
};

const schemaFor = (group: string) =>
  levels
    .flatMap((level) => Object.values(relations(group, level)))
    .map((table) => `const ${table} = Table.fromSchema("${table}", row);`)
    .join("\n");

const joinedRows = (group: string, level: string) => {
  const { table, owners, rankings, states, tags } = relations(group, level);

  return `from(${table})
    .innerJoin(${owners}, eq(${table}.c.id, ${owners}.c.parentId))
    .innerJoin(${rankings}, eq(${table}.c.id, ${rankings}.c.parentId))
    .leftJoin(${states}, eq(${table}.c.id, ${states}.c.parentId))
    .leftJoin(${tags}, eq(${table}.c.id, ${tags}.c.parentId))`;
};

const projection = (group: string, level: string) => {
  const { table, owners, rankings, states, tags } = relations(group, level);

  return `id: ${table}.c.id,
    owner: ${owners}.c.label,
    rank: ${rankings}.c.score,
    state: ${states}.c.label,
    tag: ${tags}.c.label,`;
};

const queriesFor = (
  group: string
) => `const ${group}Details = ${joinedRows(group, "details")}
  .select({ ${projection(group, "details")} });

const ${group}Events = ${joinedRows(group, "events")}
  .select({
    ${projection(group, "events")}
    details: multiset(${group}Details, eq(${group}_details.c.parentId, ${group}_events.c.id)),
  });

const ${group}Tasks = ${joinedRows(group, "tasks")}
  .select({
    ${projection(group, "tasks")}
    events: multiset(${group}Events, eq(${group}_events.c.parentId, ${group}_tasks.c.id)),
  });

const ${group}Projects = withCte("projectSummary", ${joinedRows(group, "projects")}
  .select({ ${projection(group, "projects")} }))
  .with("activeProjects", ({ projectSummary }) =>
    from(projectSummary).where(gt(projectSummary.c.rank, 0))
  )
  .from(({ activeProjects }) => activeProjects)
  .select(({ activeProjects }) => ({
    ...activeProjects.c,
    tasks: multiset(${group}Tasks, eq(${group}_tasks.c.parentId, activeProjects.c.id)),
  }));

export type ${group}Result = Output<Effect.Success<typeof ${group}Projects>>;
export type ${group}AcceptsProject = Verify<readonly Project[] extends ${group}Result ? true : false>;`;

export const workload = `import { Schema } from "effect";
import type { Effect } from "effect";
import { eq, from, gt, multiset, Table, withCte } from "../../src/index.ts";

const row = Schema.Struct({
  id: Schema.Int,
  parentId: Schema.Int,
  label: Schema.String,
  score: Schema.Int,
});

interface Entry {
  readonly id: number;
  readonly owner: string;
  readonly rank: number;
  readonly state: string | null;
  readonly tag: string | null;
}

type Event = Entry & { readonly details: readonly Entry[] };
type Task = Entry & { readonly events: readonly Event[] };
type Project = Entry & { readonly tasks: readonly Task[] };
type Output<Result extends readonly Project[]> = Result;
type Verify<Condition extends true> = Condition;

${groups.map(schemaFor).join("\n\n")}

${groups.map(queriesFor).join("\n\n")}
`;
