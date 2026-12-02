import { Effect, Effectable } from "effect";
import { flatMap } from "effect/Effect";
import { SqlClient, Statement } from "effect/sql";
import type { SqlError } from "effect/sql";

import {
  columnList,
  DdlInputError,
  foreignKeyClause,
  primaryKey,
  quoteIdentifier,
  quoteQualified,
  renderColumn,
  renderCreateTable,
  requireColumn,
  requireColumns,
  requireTable,
} from "./ddl-compile.ts";
import type { ForeignKeyTarget, TableDefinition } from "./ddl-compile.ts";
import { supportsAlterTableConstraints } from "./ddl-invariants.ts";
import { getClientDialect, unsupportedDialect } from "./dialect.ts";
import type { SqlDialect } from "./kernel/compile.ts";
import type { Column } from "./table.ts";

export interface DdlStatement<
  D extends SqlDialect = SqlDialect,
> extends Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient> {
  readonly toFragment: (dialect: D) => Statement.Fragment;
}

class Ddl extends Effectable.Class<
  void,
  SqlError.SqlError,
  SqlClient.SqlClient
> {
  readonly #operation: string;
  readonly #render: (dialect: SqlDialect) => string;

  constructor(operation: string, render: (dialect: SqlDialect) => string) {
    super();
    this.#operation = operation;
    this.#render = render;
  }

  toFragment(dialect: SqlDialect) {
    return Statement.fragment([Statement.literal(this.#render(dialect))]);
  }

  override asEffect() {
    return flatMap(SqlClient.SqlClient, (client) => {
      const dialect = getClientDialect(client);

      if (dialect === null) {
        return unsupportedDialect(
          this.#operation,
          `${this.#operation} is unsupported by this SQL driver`
        );
      }

      let fragment: Statement.Fragment;

      try {
        fragment = this.toFragment(dialect);
      } catch (error) {
        if (error instanceof DdlInputError) {
          return unsupportedDialect(this.#operation, error.message, error);
        }

        throw error;
      }

      const sql = client.withoutTransforms();

      return Effect.asVoid(sql`${fragment}`.withoutTransform);
    });
  }
}

const ddlStatement: <D extends SqlDialect = SqlDialect>(
  operation: string,
  render: (dialect: SqlDialect) => string
) => DdlStatement<D> = (operation, render) => new Ddl(operation, render);

type TableColumn<T extends TableDefinition> = T["c"][keyof T["c"]];

type CreateTableColumn<T extends TableDefinition> = T extends TableDefinition
  ? TableColumn<T>
  : never;

type MissingColumnDialect<C> = C extends Column
  ? {
      [D in SqlDialect]: C["sqlType"][D] extends undefined ? D : never;
    }[SqlDialect]
  : never;

type ColumnDialects<C> = Exclude<SqlDialect, MissingColumnDialect<C>>;

export const createTable = <
  const T extends TableDefinition,
  const Strict extends boolean = false,
>(
  table: T,
  {
    ifNotExists = false,
    strict,
  }: { readonly ifNotExists?: boolean; readonly strict?: Strict } = {}
) =>
  ddlStatement<
    Extract<
      ColumnDialects<CreateTableColumn<T>>,
      Strict extends true ? "sqlite" : SqlDialect
    >
  >("CREATE TABLE", (dialect) =>
    renderCreateTable(table, { ifNotExists, strict: strict === true }, dialect)
  );

export const dropTable = (
  table: TableDefinition,
  { ifExists = false }: { readonly ifExists?: boolean } = {}
) =>
  ddlStatement("DROP TABLE", (dialect) => {
    requireTable(table);

    return `DROP TABLE${ifExists ? " IF EXISTS" : ""} ${quoteQualified(table.identifier, dialect)}`;
  });

interface IndexDefinition<C> {
  readonly name: string;
  readonly columns: readonly [C, ...C[]];
  readonly unique?: boolean;
}

export const createIndex = <const T extends TableDefinition>(
  table: T,
  { name, columns, unique = false }: IndexDefinition<NoInfer<TableColumn<T>>>
) => {
  const indexed = [...columns];

  return ddlStatement("CREATE INDEX", (dialect) => {
    requireTable(table);
    requireColumns(table, indexed);

    const index =
      dialect === "sqlite"
        ? quoteQualified({ name, schema: table.identifier.schema }, dialect)
        : quoteIdentifier(name, dialect);

    const target =
      dialect === "sqlite"
        ? quoteIdentifier(table.identifier.name, dialect)
        : quoteQualified(table.identifier, dialect);

    return `CREATE ${unique ? "UNIQUE " : ""}INDEX ${index} ON ${target} ${columnList(indexed, dialect)}`;
  });
};

export const dropIndex = <const T extends TableDefinition>(
  table: T,
  { name, columns }: IndexDefinition<NoInfer<TableColumn<T>>>
) => {
  const indexed = [...columns];

  return ddlStatement("DROP INDEX", (dialect) => {
    requireTable(table);
    requireColumns(table, indexed);

    return dialect === "mysql"
      ? `DROP INDEX ${quoteIdentifier(name, dialect)} ON ${quoteQualified(table.identifier, dialect)}`
      : `DROP INDEX ${quoteQualified({ name, schema: table.identifier.schema }, dialect)}`;
  });
};

type ConstraintKind = "primaryKey" | "unique" | "foreignKey";

interface NamedConstraint {
  readonly kind: ConstraintKind;
  readonly name: string;
}

type AddConstraint<C> = NamedConstraint & {
  readonly columns: readonly [C, ...C[]];
} & (
    | { readonly kind: "primaryKey" | "unique" }
    | ({ readonly kind: "foreignKey" } & ForeignKeyTarget)
  );

interface AlterTable<T extends TableDefinition> {
  readonly addColumn: <const C extends TableColumn<T>>(
    column: C
  ) => DdlStatement<ColumnDialects<C>>;
  readonly dropColumn: (column: TableColumn<T>) => DdlStatement;
  readonly renameColumn: (
    column: TableColumn<T>,
    newName: string
  ) => DdlStatement;
  readonly addConstraint: (
    constraint: AddConstraint<TableColumn<T>>
  ) => DdlStatement;
  readonly dropConstraint: (constraint: NamedConstraint) => DdlStatement;
}

const mysqlDropConstraint = {
  foreignKey: "DROP FOREIGN KEY",
  primaryKey: "DROP PRIMARY KEY",
  unique: "DROP INDEX",
} satisfies Record<ConstraintKind, string>;

const requireAlterConstraints = (dialect: SqlDialect, kind: ConstraintKind) => {
  if (!supportsAlterTableConstraints(dialect)) {
    throw new DdlInputError(
      "SQLite does not support adding or dropping table constraints with ALTER TABLE"
    );
  }

  if (!Object.hasOwn(mysqlDropConstraint, kind)) {
    throw new DdlInputError("Unsupported table constraint kind");
  }
};

export const alterTable = <const T extends TableDefinition>(table: T) => {
  const statement = <D extends SqlDialect = SqlDialect>(
    render: (dialect: SqlDialect) => string
  ) =>
    ddlStatement<D>("ALTER TABLE", (dialect) => {
      requireTable(table);

      return `ALTER TABLE ${quoteQualified(table.identifier, dialect)} ${render(dialect)}`;
    });

  return {
    addColumn: <const C extends TableColumn<T>>(column: C) =>
      statement<ColumnDialects<C>>((dialect) => {
        requireColumn(table, column);

        if (!supportsAlterTableConstraints(dialect) && column.autoIncrement) {
          throw new DdlInputError(
            "SQLite does not support adding an autoIncrement column with ALTER TABLE"
          );
        }

        const primary = column.autoIncrement ? " PRIMARY KEY" : "";

        return `ADD COLUMN ${renderColumn(column, primaryKey(table), dialect)}${primary}`;
      }),
    dropColumn: (column) =>
      statement((dialect) => {
        requireColumn(table, column);

        return `DROP COLUMN ${quoteIdentifier(column.name, dialect)}`;
      }),
    renameColumn: (column, newName) =>
      statement((dialect) => {
        requireColumn(table, column);

        return `RENAME COLUMN ${quoteIdentifier(column.name, dialect)} TO ${quoteIdentifier(newName, dialect)}`;
      }),
    addConstraint: (constraint) => {
      const { kind, name } = constraint;
      const columns = [...constraint.columns];

      const foreignKey: ForeignKeyTarget | undefined =
        constraint.kind === "foreignKey"
          ? { ...constraint, references: [...constraint.references] }
          : undefined;

      return statement((dialect) => {
        requireAlterConstraints(dialect, kind);
        requireColumns(table, columns);

        const named = `ADD CONSTRAINT ${quoteIdentifier(name, dialect)}`;

        if (foreignKey !== undefined) {
          return `${named} ${foreignKeyClause(table, columns, foreignKey, dialect)}`;
        }

        const clause = kind === "primaryKey" ? "PRIMARY KEY" : "UNIQUE";

        return `${named} ${clause} ${columnList(columns, dialect)}`;
      });
    },
    dropConstraint: ({ kind, name }) =>
      statement((dialect) => {
        requireAlterConstraints(dialect, kind);

        const named = quoteIdentifier(name, dialect);

        if (dialect === "pg") {
          return `DROP CONSTRAINT ${named}`;
        }

        const clause = mysqlDropConstraint[kind];

        return kind === "primaryKey" ? clause : `${clause} ${named}`;
      }),
  } satisfies AlterTable<T>;
};
