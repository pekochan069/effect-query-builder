import { alias, from, Table } from "@pekochan069/effect-query-builder";
import * as Ddl from "@pekochan069/effect-query-builder/ddl";
import { Effect, Schema } from "effect";
import { flatMap } from "effect/Effect";
import * as Model from "effect/schema/Model";
import { SqlClient } from "effect/sql";
import type { SqlError, Statement } from "effect/sql";

const before = Table.fromSchema(
  "accounts",
  Schema.Struct({ id: Schema.Int, oldName: Schema.String })
);

const after = Table.fromSchema(
  "accounts",
  Schema.Struct({ id: Schema.Int, name: Schema.String }),
  { columns: { id: { autoIncrement: true } }, primaryKey: "id" }
);

const other = Table.fromSchema("other", Schema.Struct({ name: Schema.String }));
const aliased = alias(after, "scoped");
const derived = from(after).as("scoped");

const index = { columns: [after.c.name], name: "name_idx" } as const;
const staleIndex = { columns: [before.c.oldName], name: "old_idx" } as const;

export const migration: Effect.Effect<
  void,
  SqlError.SqlError,
  SqlClient.SqlClient
> = Effect.gen(function* migrate() {
  yield* flatMap(SqlClient.SqlClient, () =>
    Ddl.createTable(before, { ifNotExists: true })
  );
  yield* Ddl.alterTable(before).renameColumn(
    before.c.oldName,
    after.c.name.name
  );
  yield* Ddl.createIndex(after, index);
  yield* Ddl.dropIndex(after, index);
  yield* Ddl.dropTable(after, { ifExists: true });
});

export const fragment: Statement.Fragment = Ddl.alterTable(after)
  .addConstraint({ kind: "unique", name: "names", columns: [after.c.name] })
  .toFragment("pg");

// @ts-expect-error The current definition no longer has the indexed column.
Ddl.createIndex(after, staleIndex);

// @ts-expect-error The dropped index must use columns from the supplied definition.
Ddl.dropIndex(after, staleIndex);

// @ts-expect-error A column from a different table is outside this index.
Ddl.createIndex(after, { columns: [other.c.name], name: "name_idx" });

// @ts-expect-error An index needs at least one column.
Ddl.createIndex(after, { columns: [], name: "name_idx" });

// @ts-expect-error Passing a stale column as the source of a rename is an error.
Ddl.alterTable(after).renameColumn(before.c.oldName, "stale");

// @ts-expect-error A column from a different table is outside this ALTER.
Ddl.alterTable(after).dropColumn(other.c.name);

Ddl.alterTable(after).addConstraint({
  kind: "unique",
  name: "stale",
  // @ts-expect-error A removed field cannot become part of a new constraint.
  columns: [before.c.oldName],
});

// @ts-expect-error Aliases are query sources, not table definitions.
Ddl.createTable(aliased);

// @ts-expect-error Derived queries do not define schema objects.
Ddl.dropTable(derived);

// @ts-expect-error Fragment construction needs the target dialect.
Ddl.createTable(after).toFragment();

const oldPhysicalName = Table.fromSchema(
  "accounts",
  Schema.Struct({ id: Schema.Int }),
  { columns: { id: { name: "old_id" } } }
);

const newPhysicalName = Table.fromSchema(
  "accounts",
  Schema.Struct({ id: Schema.Int }),
  { columns: { id: { name: "new_id" } } }
);

const physicalIndex = {
  columns: [oldPhysicalName.c.id],
  name: "accounts_id_idx",
} as const;

// @ts-expect-error The indexed physical name has changed.
Ddl.createIndex(newPhysicalName, physicalIndex);

// @ts-expect-error The indexed physical name has changed.
Ddl.dropIndex(newPhysicalName, physicalIndex);

// @ts-expect-error The source column must carry the current physical name.
Ddl.alterTable(newPhysicalName).renameColumn(oldPhysicalName.c.id, "future_id");

class Account extends Model.Class<Account>("Account")({ id: Schema.Int }) {}

const modelAccount = Table.fromModel("accounts", Account, {
  columns: { id: { name: "account_id" } },
});

export const modelPhysicalName: "account_id" = modelAccount.c.id.name;
