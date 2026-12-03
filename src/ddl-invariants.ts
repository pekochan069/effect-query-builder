//@ option string-semantics javascript-utf16
//@ option dafny-library local

export const renderDefaultClause = (expression: string) => {
  //@ verify
  //@ contract Blank expressions produce no DEFAULT clause. Nonblank expressions appear verbatim.
  //@ ensures (\result === "") === (expression.trim() === "")
  //@ ensures \result === "" || \result === " DEFAULT " + expression
  if (expression.trim() === "") {
    return "";
  }

  return ` DEFAULT ${expression}`;
};

//@ verify
//@ contract The primary key consists of exactly one column and contains this column.
//@ ensures \result === (key.length === 1 && exists(index: int, 0 <= index && index < key.length && key[index] === columnKey))
export const isSolePrimaryKey = (key: readonly string[], columnKey: string) =>
  key.length === 1 && key[0] === columnKey;

export const sqliteDefaultSchema = "main";

//@ verify
//@ contract An explicit schema remains unchanged. An unqualified SQLite table uses main.
//@ ensures schema !== undefined ==> \result === schema
//@ ensures schema === undefined && dialect === "sqlite" ==> \result === "main"
//@ ensures schema === undefined && dialect !== "sqlite" ==> \result === undefined
export const schemaForDdl = (schema: string | undefined, dialect: string) =>
  schema ?? (dialect === "sqlite" ? sqliteDefaultSchema : undefined);

export const foldSqliteSchemaName = (name: string) => {
  //@ verify
  //@ contract SQLite folds ASCII uppercase letters and preserves every other UTF-16 code unit.
  //@ ensures \result.length === name.length
  //@ ensures forall(index: int, 0 <= index && index < name.length ==> \result.charCodeAt(index) === (65 <= name.charCodeAt(index) && name.charCodeAt(index) <= 90 ? name.charCodeAt(index) + 32 : name.charCodeAt(index)))
  let folded = "";

  for (let index = 0; index < name.length; index += 1) {
    //@ invariant 0 <= index && index <= name.length
    //@ invariant folded.length === index
    //@ invariant forall(i: int, 0 <= i && i < index ==> folded.charCodeAt(i) === (65 <= name.charCodeAt(i) && name.charCodeAt(i) <= 90 ? name.charCodeAt(i) + 32 : name.charCodeAt(i)))
    // oxlint-disable-next-line unicorn/prefer-code-point -- SQLite folds ASCII without changing other UTF-16 code units.
    const code = name.charCodeAt(index);

    folded +=
      code >= 65 && code <= 90
        ? // oxlint-disable-next-line unicorn/prefer-code-point -- The fold substitutes exactly one UTF-16 code unit.
          String.fromCharCode(code + 32)
        : name.slice(index, index + 1);
  }

  return folded;
};

interface ForeignKeyTableName {
  readonly name: string;
  readonly schema?: string;
}

interface ForeignKeyTargetColumn {
  readonly table: ForeignKeyTableName;
}

//@ verify
//@ contract The target has the same arity as the local key and all references name the same qualified table.
//@ ensures \result === (references.length === columnCount && forall(reference: ForeignKeyTargetColumn, references.includes(reference) ==> reference.table.name === table.name && reference.table.schema === table.schema))
export const foreignKeyTargetsMatch = (
  references: readonly ForeignKeyTargetColumn[],
  columnCount: number,
  table: ForeignKeyTableName
) =>
  references.length === columnCount &&
  references.every(
    (reference) =>
      reference.table.name === table.name &&
      reference.table.schema === table.schema
  );

//@ verify
//@ contract A non-nullable column or any member of a primary key needs a NOT NULL clause.
//@ ensures \result === " NOT NULL" || \result === ""
//@ ensures (\result === " NOT NULL") === (!nullable || key.includes(column))
export const renderNullabilityClause = (
  nullable: boolean,
  key: readonly string[],
  column: string
) => (nullable && !key.includes(column) ? "" : " NOT NULL");

export const postgresSerialType = (type: string) => {
  //@ verify
  //@ contract PostgreSQL integer type spellings map to their corresponding serial width. Other types have no serial type.
  //@ ensures (\result === "SMALLSERIAL") === (type === "SMALLINT" || type === "INT2")
  //@ ensures (\result === "SERIAL") === (type === "INT" || type === "INTEGER" || type === "INT4")
  //@ ensures (\result === "BIGSERIAL") === (type === "BIGINT" || type === "INT8")
  //@ ensures \result === undefined || \result === "SMALLSERIAL" || \result === "SERIAL" || \result === "BIGSERIAL"
  if (type === "SMALLINT" || type === "INT2") {
    return "SMALLSERIAL";
  }

  if (type === "INT" || type === "INTEGER" || type === "INT4") {
    return "SERIAL";
  }

  return type === "BIGINT" || type === "INT8" ? "BIGSERIAL" : undefined;
};

//@ verify
//@ contract MySQL rejects SET DEFAULT. Other dialects permit it.
//@ ensures \result === (dialect !== "mysql" || action !== "SET DEFAULT")
export const supportsForeignKeyAction = (dialect: string, action: string) =>
  !(dialect === "mysql" && action === "SET DEFAULT");

//@ verify
//@ contract SQLite cannot alter table constraints or add an auto-increment column.
//@ ensures !\result === (dialect === "sqlite")
export const supportsAlterTableConstraints = (dialect: string) =>
  dialect !== "sqlite";

interface GeneratedStorageOptions {
  readonly generated?: boolean;
  readonly autoIncrement?: boolean;
}

//@ verify
//@ contract Either generated-column option causes the column to be omitted from writes.
//@ ensures \result === (options !== undefined && (options.generated === true || options.autoIncrement === true))
export const hasGeneratedStorage = (
  options: GeneratedStorageOptions | undefined
) => options?.generated === true || options?.autoIncrement === true;

export const isUniformStorage = (
  types: readonly (string | undefined)[],
  expected: string
) => {
  //@ verify
  //@ contract Storage is uniform when every inferred member has the expected type.
  //@ ensures \result === forall(index: int, 0 <= index && index < types.length ==> types[index] === expected)
  let index = 0;

  while (index < types.length) {
    //@ invariant 0 <= index && index <= types.length
    //@ invariant forall(i: int, 0 <= i && i < index ==> types[i] === expected)
    if (types[index] !== expected) {
      return false;
    }

    index += 1;
  }

  return true;
};

//@ verify
//@ contract Native columns require an explicit type for each dialect. Legacy columns may use schema inference.
//@ ensures native !== undefined ==> \result === native
//@ ensures native === undefined && override !== undefined ==> \result === override
//@ ensures native === undefined && override === undefined && usesNative ==> \result === undefined
//@ ensures native === undefined && override === undefined && !usesNative ==> \result === inferred
export const resolveSqlType = (
  inferred: string | undefined,
  override: string | undefined,
  native: string | undefined,
  usesNative: boolean
) => native ?? override ?? (usesNative ? undefined : inferred);

export const renderStrictClause = (strict: boolean, dialect: string) => {
  //@ verify
  //@ contract A strict table requires SQLite and adds the STRICT option. A nonstrict table adds no option.
  //@ ensures !strict ==> \result === ""
  //@ ensures strict && dialect === "sqlite" ==> \result === " STRICT"
  //@ ensures strict && dialect !== "sqlite" ==> \result === undefined
  if (!strict) {
    return "";
  }

  return dialect === "sqlite" ? " STRICT" : undefined;
};

//@ verify
//@ contract Raw SQL type expressions have non-whitespace text and contain no NUL.
//@ ensures \result === (text.trim() !== "" && !text.includes("\0"))
export const isValidSqlTypeExpression = (text: string) =>
  text.trim().length > 0 && !text.includes("\0");

//@ type real
type SqlTypeModifier = number;

//@ verify
//@ contract A valid modifier is a nonnegative integer in the JavaScript safe range.
//@ ensures \result === (value >= 0 && value <= 9007199254740991 && Math.trunc(value) === value)
export const isValidSqlTypeModifier = (value: SqlTypeModifier) =>
  Number.isSafeInteger(value) && value >= 0;
