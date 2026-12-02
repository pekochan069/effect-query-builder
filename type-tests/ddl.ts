import {
  alias,
  defineSqlType,
  from,
  Table,
} from "@pekochan069/effect-query-builder";
import type {
  Column,
  ColumnOptions,
  SqlTypeDeclaration,
  TableOptions,
} from "@pekochan069/effect-query-builder";
import * as Ddl from "@pekochan069/effect-query-builder/ddl";
import { Effect, Schema } from "effect";
import type { Types } from "effect";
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

type Check<T extends true> = T;

type FragmentDialect<T extends Ddl.DdlStatement<never>> = Parameters<
  T["toFragment"]
>[0];

const inet = defineSqlType({ pg: { name: "inet" } });

const mysqlInet = defineSqlType({
  mysql: { name: "varchar", modifiers: [43] },
});

const nativeTable = Table.fromSchema(
  "hosts",
  Schema.Struct({
    address: Schema.String,
    subnet: Schema.String,
    name: Schema.String,
  }),
  {
    columns: {
      address: { nativeType: inet, sqlType: { sqlite: "TEXT" } },
      subnet: { nativeType: inet },
    },
  }
);

const nativeCreate = Ddl.createTable(nativeTable);

const nativeAlter = Ddl.alterTable(nativeTable).addColumn(
  nativeTable.c.address
);

const legacyAlter = Ddl.alterTable(nativeTable).addColumn(nativeTable.c.name);
const strictCreate = Ddl.createTable(after, { strict: true });
declare const condition: boolean;
const conditionalStrictCreate = Ddl.createTable(after, { strict: condition });

export type CreateUsesEveryColumnsDialects = Check<
  Types.Equals<FragmentDialect<typeof nativeCreate>, "pg">
>;

export type AddColumnUsesItsNativeAndFallbackDialects = Check<
  Types.Equals<FragmentDialect<typeof nativeAlter>, "pg" | "sqlite">
>;

export type AddLegacyColumnSupportsAllDialects = Check<
  Types.Equals<FragmentDialect<typeof legacyAlter>, "pg" | "sqlite" | "mysql">
>;

export type StrictUsesOnlySQLite = Check<
  Types.Equals<FragmentDialect<typeof strictCreate>, "sqlite">
>;

export type RuntimeStrictAllowsClientSelection = Check<
  Types.Equals<
    FragmentDialect<typeof conditionalStrictCreate>,
    "pg" | "sqlite" | "mysql"
  >
>;

const declaredConditionally = Table.fromSchema(
  "hosts",
  Schema.Struct({ address: Schema.String }),
  {
    columns: {
      address: {
        nativeType: condition ? inet : mysqlInet,
        sqlType: { sqlite: "TEXT" },
      },
    },
  }
);

const conditionalCreate = Ddl.createTable(declaredConditionally);

export type ConditionalNativeTypeUsesItsSharedFallback = Check<
  Types.Equals<FragmentDialect<typeof conditionalCreate>, "sqlite">
>;

const anotherNativeTable = Table.fromSchema(
  "other_hosts",
  Schema.Struct({ host: Schema.String }),
  { columns: { host: { nativeType: inet } } }
);

const eitherNativeCreate = Ddl.createTable(
  condition ? nativeTable : anotherNativeTable
);

export type CreateUsesDialectsCommonToBothPossibleTables = Check<
  Types.Equals<FragmentDialect<typeof eitherNativeCreate>, "pg">
>;

type HostColumn = Column & Pick<typeof anotherNativeTable.c.host, "sqlType">;

const annotatedNativeTable: Omit<typeof anotherNativeTable, "c"> & {
  readonly c: { readonly host: HostColumn };
} = anotherNativeTable;

const annotatedNativeCreate = Ddl.createTable(annotatedNativeTable);

const annotatedNativeAlter = Ddl.alterTable(annotatedNativeTable).addColumn(
  annotatedNativeTable.c.host
);

export type AnnotatedNativeCreateUsesKnownDialects = Check<
  Types.Equals<FragmentDialect<typeof annotatedNativeCreate>, "pg">
>;

export type AnnotatedNativeAlterUsesKnownDialects = Check<
  Types.Equals<FragmentDialect<typeof annotatedNativeAlter>, "pg">
>;

declare const dynamicFallback: string | undefined;

export const tableWithDynamicFallback = Table.fromSchema(
  "hosts",
  Schema.Struct({ address: Schema.String }),
  { columns: { address: { nativeType: inet, sqlType: dynamicFallback } } }
);

const hostSchema = Schema.Struct({ address: Schema.String });

const optionalDescriptor = defineSqlType({
  pg: condition ? { name: "inet" } : undefined,
});

const tableWithOptionalDescriptor = Table.fromSchema("hosts", hostSchema, {
  columns: { address: { nativeType: optionalDescriptor } },
});

const optionalDescriptorCreate = Ddl.createTable(tableWithOptionalDescriptor);

export type OptionalDescriptorSupportsNoDialect = Check<
  Types.Equals<FragmentDialect<typeof optionalDescriptorCreate>, never>
>;

export type OptionalDescriptorRetainsPossibleSqlType = Check<
  Types.Equals<
    typeof tableWithOptionalDescriptor.c.address.sqlType.pg,
    string | undefined
  >
>;

export type MissingDescriptorRetainsUndefinedSqlType = Check<
  Types.Equals<
    typeof tableWithOptionalDescriptor.c.address.sqlType.sqlite,
    undefined
  >
>;

const widenedDeclaration: SqlTypeDeclaration = inet;

const tableWithWidenedDeclaration = Table.fromSchema("hosts", hostSchema, {
  columns: { address: { nativeType: widenedDeclaration } },
});

const widenedDeclarationCreate = Ddl.createTable(tableWithWidenedDeclaration);

export type WidenedDeclarationSupportsNoDialect = Check<
  Types.Equals<FragmentDialect<typeof widenedDeclarationCreate>, never>
>;

const tableWithOptionalFallback = Table.fromSchema("hosts", hostSchema, {
  columns: {
    address: {
      nativeType: inet,
      sqlType: { sqlite: condition ? "TEXT" : undefined },
    },
  },
});

const optionalFallbackAlter = Ddl.alterTable(
  tableWithOptionalFallback
).addColumn(tableWithOptionalFallback.c.address);

export type OptionalFallbackSupportsOnlyPostgres = Check<
  Types.Equals<FragmentDialect<typeof optionalFallbackAlter>, "pg">
>;

const tableWithOptionalNativeType = Table.fromSchema("hosts", hostSchema, {
  columns: { address: { nativeType: condition ? inet : undefined } },
});

const optionalNativeTypeCreate = Ddl.createTable(tableWithOptionalNativeType);

export type OptionalNativeTypeSupportsOnlyPostgres = Check<
  Types.Equals<FragmentDialect<typeof optionalNativeTypeCreate>, "pg">
>;

const tableWithConditionalOptions = Table.fromSchema("hosts", hostSchema, {
  columns: {
    address: condition ? { nativeType: inet } : { default: "'::1'" },
  },
});

const conditionalOptionsCreate = Ddl.createTable(tableWithConditionalOptions);

export type ConditionalOptionsSupportOnlyPostgres = Check<
  Types.Equals<FragmentDialect<typeof conditionalOptionsCreate>, "pg">
>;

declare const optionalSettings: {
  readonly columns?: {
    readonly address?: { readonly nativeType: typeof inet };
  };
};

const optionalSettingsCreate = Ddl.createTable(
  Table.fromSchema("hosts", hostSchema, optionalSettings)
);

export type OptionalSettingsSupportOnlyPostgres = Check<
  Types.Equals<FragmentDialect<typeof optionalSettingsCreate>, "pg">
>;

declare const widenedOptions: TableOptions<"address">;

const widenedOptionsCreate = Ddl.createTable(
  Table.fromSchema("hosts", hostSchema, widenedOptions)
);

export type WidenedOptionsSupportNoDialect = Check<
  Types.Equals<FragmentDialect<typeof widenedOptionsCreate>, never>
>;

declare const legacyOptions: {
  readonly columns?: Readonly<
    Record<string, Omit<ColumnOptions, "nativeType">>
  >;
};

const legacyOptionsCreate = Ddl.createTable(
  Table.fromSchema("hosts", hostSchema, legacyOptions)
);

export type WidenedLegacyOptionsSupportAllDialects = Check<
  Types.Equals<
    FragmentDialect<typeof legacyOptionsCreate>,
    "pg" | "sqlite" | "mysql"
  >
>;

const explicitSchema = Table.fromSchema<"hosts", typeof hostSchema.fields>(
  "hosts",
  hostSchema,
  { primaryKey: "address" }
);

const explicitSchemaCreate = Ddl.createTable(explicitSchema);

export type ExplicitSchemaLegacyOptionsSupportAllDialects = Check<
  Types.Equals<
    FragmentDialect<typeof explicitSchemaCreate>,
    "pg" | "sqlite" | "mysql"
  >
>;

const hostModel = Model.Struct(hostSchema.fields);

const explicitModel = Table.fromModel<"hosts", typeof hostModel>(
  "hosts",
  hostModel,
  { primaryKey: "address" }
);

const explicitModelCreate = Ddl.createTable(explicitModel);

export type ExplicitModelLegacyOptionsSupportAllDialects = Check<
  Types.Equals<
    FragmentDialect<typeof explicitModelCreate>,
    "pg" | "sqlite" | "mysql"
  >
>;

const explicitWidenedOptionsCreate = Ddl.createTable(
  Table.fromSchema<"hosts", typeof hostSchema.fields>(
    "hosts",
    hostSchema,
    widenedOptions
  )
);

export type ExplicitWidenedOptionsSupportNoDialect = Check<
  Types.Equals<FragmentDialect<typeof explicitWidenedOptionsCreate>, never>
>;

const stringKey = "2";

const numericKeyTable = Table.fromSchema(
  "hosts",
  Schema.Struct({ 1: Schema.String, 2: Schema.String }),
  {
    columns: {
      1: { nativeType: inet },
      [stringKey]: { nativeType: inet, sqlType: { sqlite: "TEXT" } },
    },
  }
);

const numericKeyCreate = Ddl.createTable(numericKeyTable);

const numericKeyAlter = Ddl.alterTable(numericKeyTable).addColumn(
  numericKeyTable.c[1]
);

export type NumericOptionsKeyRestrictsCreate = Check<
  Types.Equals<FragmentDialect<typeof numericKeyCreate>, "pg">
>;

export type NumericOptionsKeyRestrictsAlter = Check<
  Types.Equals<FragmentDialect<typeof numericKeyAlter>, "pg">
>;

const stringOptionsKeyAlter = Ddl.alterTable(numericKeyTable).addColumn(
  numericKeyTable.c[2]
);

export type StringOptionsKeyRestrictsAlter = Check<
  Types.Equals<FragmentDialect<typeof stringOptionsKeyAlter>, "pg" | "sqlite">
>;

const overlappingOptions = {
  columns: { address: { nativeType: inet, sqlType: { pg: "TEXT" } } },
};

export type RejectsOverlappingOptions = Check<
  Types.Equals<
    Parameters<
      typeof Table.fromSchema<
        "hosts",
        typeof hostSchema.fields,
        typeof overlappingOptions
      >
    >[2],
    never
  >
>;
