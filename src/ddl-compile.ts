import { Predicate } from "effect";

import {
  foldSqliteSchemaName,
  isSolePrimaryKey,
  postgresSerialType,
  renderDefaultClause,
  renderNullabilityClause,
  renderStrictClause,
  schemaForDdl,
  sqliteDefaultSchema,
  supportsForeignKeyAction,
} from "./ddl-invariants.ts";
import type { QualifiedName } from "./kernel/ast.ts";
import type { SqlDialect } from "./kernel/compile.ts";
import { quoteWithDoubledDelimiter } from "./kernel/invariants.ts";
import {
  isColumn,
  isForeignKeyAction,
  isTableSource,
  validateForeignKeyReferences,
  validateIdentifier,
} from "./table.ts";
import type { Column, ForeignKey, TableOptions, TableSource } from "./table.ts";

export interface TableDefinition extends TableSource {
  readonly alias?: never;
  readonly constraints: Pick<
    TableOptions,
    "foreignKeys" | "primaryKey" | "unique"
  >;
}

export class DdlInputError extends TypeError {
  override readonly name = "DdlInputError";
}

export const requireTable = (table: TableDefinition) => {
  if (
    !isTableSource(table) ||
    table.alias !== undefined ||
    !Object.hasOwn(table, "constraints")
  ) {
    throw new DdlInputError("DDL requires an unaliased table definition");
  }
};

const checkInput = (validate: () => void) => {
  try {
    validate();
  } catch (error) {
    if (error instanceof TypeError) {
      throw new DdlInputError(error.message);
    }

    throw error;
  }
};

export const quoteIdentifier = (name: string, dialect: SqlDialect) => {
  checkInput(() => {
    validateIdentifier(name);
  });

  return quoteWithDoubledDelimiter(name, dialect === "mysql" ? "`" : '"');
};

export const quoteQualified = (
  { name, schema }: QualifiedName,
  dialect: SqlDialect
) => {
  const namespace = schemaForDdl(schema, dialect);

  return namespace === undefined
    ? quoteIdentifier(name, dialect)
    : `${quoteIdentifier(namespace, dialect)}.${quoteIdentifier(name, dialect)}`;
};

export const columnList = (
  columns: readonly Pick<Column, "name">[],
  dialect: SqlDialect
) =>
  `(${columns.map(({ name }) => quoteIdentifier(name, dialect)).join(", ")})`;

export const primaryKey = ({ constraints }: TableDefinition) => {
  const key = constraints.primaryKey;

  return Predicate.isString(key) ? [key] : (key ?? []);
};

const mysqlInteger =
  /^(?:TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT)(?:\s*\(\s*\d+\s*\))?(?:\s+UNSIGNED)?(?:\s+ZEROFILL)?$/iu;

const columnType = (column: Column, dialect: SqlDialect) => {
  const type = column.sqlType[dialect]?.trim();

  if (type === undefined || type === "") {
    const hint =
      column.nativeType === undefined
        ? "set its sqlType"
        : "declare its nativeType or set its sqlType";

    throw new DdlInputError(
      `No SQL type for ${column.table.name}.${column.key} on ${dialect}; ${hint}`
    );
  }

  return type;
};

const autoIncrementColumn = (
  column: Column,
  type: string,
  dialect: SqlDialect
) => {
  const name = quoteIdentifier(column.name, dialect);

  if (column.default !== undefined) {
    throw new DdlInputError(
      "An autoIncrement column cannot have an explicit default"
    );
  }

  switch (dialect) {
    case "pg": {
      const serial = postgresSerialType(type.toUpperCase());

      if (serial !== undefined) {
        return `${name} ${serial} NOT NULL`;
      }

      break;
    }

    case "sqlite": {
      if (type.toUpperCase() === "INTEGER") {
        return `${name} INTEGER PRIMARY KEY AUTOINCREMENT`;
      }

      break;
    }

    case "mysql": {
      if (mysqlInteger.test(type)) {
        return `${name} ${type} NOT NULL AUTO_INCREMENT`;
      }

      break;
    }

    default: {
      dialect satisfies never;
    }
  }

  throw new DdlInputError(
    `An autoIncrement column requires an integer SQL type on ${dialect}`
  );
};

export const renderColumn = (
  column: Column,
  key: readonly string[],
  dialect: SqlDialect
) => {
  const type = columnType(column, dialect);

  if (column.autoIncrement) {
    if (!isSolePrimaryKey(key, column.key)) {
      throw new DdlInputError(
        "An autoIncrement column must be the sole primary key"
      );
    }

    return autoIncrementColumn(column, type, dialect);
  }

  const dbDefault =
    column.default === undefined ? "" : renderDefaultClause(column.default);

  if (column.default !== undefined && dbDefault === "") {
    throw new DdlInputError(
      `Default SQL expression for ${column.table.name}.${column.key} must not be empty`
    );
  }

  const notNull = renderNullabilityClause(column.nullable, key, column.key);

  return `${quoteIdentifier(column.name, dialect)} ${type}${notNull}${dbDefault}`;
};

export type ForeignKeyTarget = Pick<
  ForeignKey,
  "references" | "onDelete" | "onUpdate"
>;

const foreignKeyAction = (
  event: "DELETE" | "UPDATE",
  action: ForeignKeyTarget["onDelete"],
  dialect: SqlDialect
) => {
  if (action === undefined) {
    return "";
  }

  if (
    !isForeignKeyAction(action) ||
    !supportsForeignKeyAction(dialect, action)
  ) {
    throw new DdlInputError(
      `Unsupported ON ${event} foreign key action on ${dialect}`
    );
  }

  return ` ON ${event} ${action}`;
};

const sqliteSchema = (name: QualifiedName) =>
  foldSqliteSchemaName(name.schema ?? sqliteDefaultSchema);

export const foreignKeyClause = (
  table: TableDefinition,
  columns: readonly Column[],
  { references, onDelete, onUpdate }: ForeignKeyTarget,
  dialect: SqlDialect
) => {
  checkInput(() => {
    validateForeignKeyReferences(columns.length, references);
  });

  const [{ table: target }] = references;

  if (
    dialect === "sqlite" &&
    sqliteSchema(target) !== sqliteSchema(table.identifier)
  ) {
    throw new DdlInputError(
      "SQLite foreign keys must reference a table in the same schema"
    );
  }

  const targetName =
    dialect === "sqlite"
      ? quoteIdentifier(target.name, dialect)
      : quoteQualified(target, dialect);

  return `FOREIGN KEY ${columnList(columns, dialect)} REFERENCES ${targetName} ${columnList(references, dialect)}${foreignKeyAction("DELETE", onDelete, dialect)}${foreignKeyAction("UPDATE", onUpdate, dialect)}`;
};

const getColumns = (table: TableDefinition, keys: readonly string[]) =>
  keys.map((key) => {
    const column = table.c[key];

    if (column === undefined) {
      throw new DdlInputError(
        "DDL constraints must use columns from the table definition"
      );
    }

    return column;
  });

export const renderCreateTable = (
  table: TableDefinition,
  {
    ifNotExists,
    strict,
  }: { readonly ifNotExists: boolean; readonly strict: boolean },
  dialect: SqlDialect
) => {
  requireTable(table);

  const suffix = renderStrictClause(strict, dialect);

  if (suffix === undefined) {
    throw new DdlInputError("CREATE TABLE STRICT is only supported by SQLite");
  }

  const columns = Object.values(table.c);

  if (columns.length === 0) {
    throw new DdlInputError("CREATE TABLE requires at least one column");
  }

  const key = primaryKey(table);

  const definitions = columns.map((column) =>
    renderColumn(column, key, dialect)
  );

  if (
    key.length > 0 &&
    !(
      dialect === "sqlite" && columns.some(({ autoIncrement }) => autoIncrement)
    )
  ) {
    definitions.push(
      `PRIMARY KEY ${columnList(getColumns(table, key), dialect)}`
    );
  }

  for (const unique of table.constraints.unique ?? []) {
    definitions.push(
      `UNIQUE ${columnList(getColumns(table, unique), dialect)}`
    );
  }

  for (const foreignKey of table.constraints.foreignKeys ?? []) {
    definitions.push(
      foreignKeyClause(
        table,
        getColumns(table, foreignKey.columns),
        foreignKey,
        dialect
      )
    );
  }

  return `CREATE TABLE${ifNotExists ? " IF NOT EXISTS" : ""} ${quoteQualified(table.identifier, dialect)} (${definitions.join(", ")})${suffix}`;
};

export const requireColumn = (table: TableDefinition, column: Column) => {
  if (!isColumn(column) || table.c[column.key] !== column) {
    throw new DdlInputError("DDL requires a column from the table definition");
  }
};

export const requireColumns = (
  table: TableDefinition,
  columns: readonly Column[]
) => {
  if (columns.length === 0 || new Set(columns).size !== columns.length) {
    throw new DdlInputError(
      "DDL requires at least one column and no repeated columns"
    );
  }

  for (const column of columns) {
    requireColumn(table, column);
  }
};
