import {
  $notNull,
  alias,
  eq,
  from,
  isNotNull,
  Table,
  withCte,
} from "@pekochan069/effect-query-builder";
import { Schema } from "effect";
import type { Effect, Types } from "effect";

const employeeSchema = Schema.Struct({
  id: Schema.Int,
  managerId: Schema.NullOr(Schema.Int),
});

const employees = Table.fromSchema("employees", employeeSchema);
const managers = alias(employees, "managers");

const archivedEmployees = Table.fromSchema(
  { schema: "archive", name: "employees" },
  employeeSchema
);

const base = from(employees);
const archivedProjection = { id: archivedEmployees.c.id };
const selectArchived = base.select<typeof archivedProjection>;

type Check<T extends true> = T;

export type RejectsColumnFromAnotherSchema = Check<
  typeof archivedProjection extends Parameters<typeof selectArchived>[0]
    ? false
    : true
>;

const fields = { employeeId: employees.c.id, managerId: managers.c.id };
const matchManager = eq(employees.c.managerId, managers.c.id);
const left = base.leftJoin(managers, matchManager).select(fields);
const right = base.rightJoin(managers, matchManager).select(fields);
const full = base.fullJoin(managers, matchManager).select(fields);

export type LeftJoin = Check<
  Types.Equals<
    Effect.Success<typeof left>,
    readonly {
      readonly employeeId: number;
      readonly managerId: number | null;
    }[]
  >
>;

export type RightJoin = Check<
  Types.Equals<
    Effect.Success<typeof right>,
    readonly {
      readonly employeeId: number | null;
      readonly managerId: number;
    }[]
  >
>;

export type FullJoin = Check<
  Types.Equals<
    Effect.Success<typeof full>,
    readonly {
      readonly employeeId: number | null;
      readonly managerId: number | null;
    }[]
  >
>;

const narrowed = left
  .where(isNotNull(managers.c.id))
  .$narrow<{ readonly managerId: number }>();

const asserted = narrowed.$assertType<{
  readonly employeeId: number;
  readonly managerId: number;
}>();

export type NarrowedRow = Check<
  Types.Equals<
    Effect.Success<typeof narrowed>,
    readonly { readonly employeeId: number; readonly managerId: number }[]
  >
>;

export type AssertedRow = Check<
  Types.Equals<Effect.Success<typeof asserted>, Effect.Success<typeof narrowed>>
>;

const narrowUnknownKey = left.$narrow<{
  readonly employeeId: 1;
  readonly other: number;
}>;

const assertBroaderRow = narrowed.$assertType<{
  readonly employeeId: number;
  readonly managerId: number | null;
}>;

export type RejectsNarrowingUnknownKey = Check<
  Types.Equals<Parameters<typeof narrowUnknownKey>, [never]>
>;

export type RejectsAssertingBroaderRow = Check<
  Types.Equals<Parameters<typeof assertBroaderRow>, [never]>
>;

const required = base.leftJoin(managers, matchManager).select({
  managerId: $notNull(employees.c.managerId),
  manager: $notNull(managers.c.id),
  optionalManager: managers.c.id,
});

export type RequiredColumns = Check<
  Types.Equals<
    Effect.Success<typeof required>,
    readonly {
      readonly managerId: number;
      readonly manager: number;
      readonly optionalManager: number | null;
    }[]
  >
>;

const managersView = required.as("managers_view");

const forwarded = from(managersView).select({
  manager: managersView.c.manager,
  managerId: managersView.c.managerId,
  optionalManager: managersView.c.optionalManager,
});

const fromManagersCte = withCte("cte", forwarded)
  .from(({ cte }) => cte)
  .select(({ cte }) => ({
    manager: cte.c.manager,
    managerId: cte.c.managerId,
    optionalManager: cte.c.optionalManager,
  }));

export type ForwardedRequiredColumns = Check<
  Types.Equals<
    Effect.Success<typeof fromManagersCte>,
    Effect.Success<typeof required>
  >
>;
