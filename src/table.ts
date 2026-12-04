import { Effect, Predicate, Schema, Struct } from "effect";
import { flatMap, forEach } from "effect/Effect";
import * as Model from "effect/schema/Model";
import type {
  TypeId,
  Extract as Variant,
  Struct as VariantStruct,
} from "effect/schema/VariantSchema";
import type { SqlConnection, SqlError, Statement } from "effect/sql";
import type { Mutable } from "effect/Types";

import { columnName, hasDuplicateColumnNames } from "./column-names.ts";
import type { ColumnNaming } from "./column-names.ts";
import { inferColumnStorage } from "./column-storage.ts";
import type { SqlTypes } from "./column-storage.ts";
import {
  foreignKeyTargetsMatch,
  hasGeneratedStorage,
  resolveSqlType,
} from "./ddl-invariants.ts";
import type { DialectSource, MissingSourceDialect } from "./dialect.ts";
import type { QualifiedName } from "./kernel/ast.ts";
import type { SqlDialect } from "./kernel/compile.ts";
import { isValidSqlIdentifier } from "./kernel/invariants.ts";
import { defineSqlType, renderSqlType } from "./sql-type.ts";
import type {
  FrozenSqlType,
  SqlTypeDeclaration,
  SqlTypeDescriptor,
  SqlTypeUsage,
} from "./sql-type.ts";

type KeyOf<Fields> = Extract<keyof Fields, string | number>;

type ColumnKey<Fields> = `${KeyOf<Fields>}`;

type NonEmpty<T> = readonly [T, ...T[]];

type TableName = string | QualifiedName;

type ResolvedName<Name extends TableName> = Name extends string
  ? { readonly name: Name }
  : Name;

type Nullable<Encoded> = unknown extends Encoded
  ? boolean
  : null extends Encoded
    ? true
    : false;

type TableSchema<Name extends QualifiedName> = Name extends QualifiedName
  ? "schema" extends keyof Name
    ? Name["schema"]
    : undefined
  : never;

const ColumnTypeId = Symbol("effect-query-builder/Column");
const TableTypeId = Symbol("effect-query-builder/Table");
declare const MissingSqlTypeDialects: unique symbol;
const definitionColumns = new WeakSet<ForeignKey["references"][number]>();

export interface Column<
  Name extends QualifiedName = QualifiedName,
  Key extends string = string,
  Field extends Schema.Constraint = Schema.Constraint,
  IsNullable extends boolean = Nullable<Field["Encoded"]>,
  SchemaName extends QualifiedName["schema"] = TableSchema<Name>,
  MissingDialects = unknown,
  Native extends SqlTypeDeclaration | undefined =
    | SqlTypeDeclaration
    | undefined,
> {
  readonly [ColumnTypeId]: SchemaName;
  readonly [MissingSqlTypeDialects]?: MissingDialects;
  readonly table: Name;
  readonly key: Key;
  readonly name: string;
  readonly schema: Field;
  readonly nullable: IsNullable;
  readonly sqlType: SqlTypes;
  readonly nativeType?: Native;
  readonly default?: string;
  readonly generated: boolean;
  readonly autoIncrement?: true;
}

export const isColumn = (value: unknown): value is Column =>
  Predicate.hasProperty(value, ColumnTypeId);

type Columns<
  Name extends QualifiedName,
  Fields extends Schema.Struct.Fields,
  Options,
> = {
  readonly [Key in KeyOf<Fields> as `${Key}`]: Column<
    Name,
    `${Key}`,
    Fields[Key],
    Nullable<Fields[Key]["Encoded"]>,
    TableSchema<Name>,
    MissingSettingDialects<NativeColumnSetting<Options, `${Key}`>>,
    DeclaredNativeType<NativeColumnSetting<Options, `${Key}`>>
  > & {
    readonly name: ColumnSetting<Options, Key> extends {
      readonly name: infer PhysicalName extends string;
    }
      ? PhysicalName
      : string;
  } & DeclaredNativeMetadata<NativeColumnSetting<Options, `${Key}`>>;
};

export interface ColumnOptions {
  readonly name?: string;
  readonly sqlType?: string | Readonly<Partial<SqlTypes>>;
  readonly nativeType?: SqlTypeDeclaration;
  readonly default?: string;
  readonly generated?: boolean;
  readonly autoIncrement?: boolean;
}

type OptionValue<Options, Key extends PropertyKey> = Options extends unknown
  ? Key extends keyof Options
    ? Options[Key]
    : undefined
  : never;

type SettingsByColumnKey<Settings> = {
  [
    Key in keyof Settings as Key extends string | number ? `${Key}` : never
  ]: Settings[Key];
};

type NativeColumnSetting<Options, Key extends string> = OptionValue<
  SettingsByColumnKey<OptionValue<Options, "columns">>,
  Key
>;

type ConflictingSqlTypeDialects<Setting> = {
  [D in SqlDialect]: [Setting] extends [
    {
      readonly nativeType: Readonly<Record<D, SqlTypeDescriptor>>;
      readonly sqlType: string | Readonly<Record<D, string>>;
    },
  ]
    ? D
    : never;
}[SqlDialect];

type MissingNativeDialects<Declaration, Override> = [Declaration] extends [
  never,
]
  ? never
  : {
      [D in SqlDialect]: [Declaration] extends [
        Readonly<Record<D, SqlTypeDescriptor>>,
      ]
        ? never
        : [Override] extends [string | Readonly<Record<D, string>>]
          ? never
          : D;
    }[SqlDialect];

type MissingSettingDialects<Setting> = Setting extends unknown
  ? MissingNativeDialects<
      Extract<OptionValue<Setting, "nativeType">, SqlTypeDeclaration>,
      OptionValue<Setting, "sqlType">
    >
  : never;

type KnownMissingSqlTypeDialects<Declaration, Override> = {
  [D in SqlDialect]: [
    | Extract<OptionValue<Declaration, D>, SqlTypeDescriptor>
    | Extract<Override | OptionValue<Override, D>, string>,
  ] extends [never]
    ? D
    : never;
}[SqlDialect];

type DeclaredNativeMetadata<Setting> = Setting extends {
  readonly nativeType: infer Declaration extends SqlTypeDeclaration;
}
  ? {
      readonly nativeType: FrozenSqlType<Declaration>;
      readonly sqlType: {
        readonly [
          D in KnownMissingSqlTypeDialects<
            Declaration,
            OptionValue<Setting, "sqlType">
          >
        ]: undefined;
      };
    }
  : unknown;

type DeclaredNativeType<Setting> = Setting extends {
  readonly nativeType: infer Declaration extends SqlTypeDeclaration;
}
  ? FrozenSqlType<Declaration>
  : undefined;

export type MissingColumnDialect<C> = C extends Column
  ? | Extract<C[typeof MissingSqlTypeDialects], SqlDialect>
    | {
        [D in SqlDialect]: C["sqlType"][D] extends undefined ? D : never;
      }[SqlDialect]
  : never;

type GeneratedColumnSetting =
  | { readonly generated: true }
  | { readonly autoIncrement: true };

const isGenerated = (
  options: ColumnOptions | undefined
): options is GeneratedColumnSetting => hasGeneratedStorage(options);

const foreignKeyActions = [
  "NO ACTION",
  "RESTRICT",
  "CASCADE",
  "SET NULL",
  "SET DEFAULT",
] as const;

export type ForeignKeyAction = (typeof foreignKeyActions)[number];

export const isForeignKeyAction = (
  action: unknown
): action is ForeignKeyAction =>
  foreignKeyActions.some((supported) => action === supported);

export interface ForeignKey<Key extends string = string> {
  readonly columns: NonEmpty<Key>;
  readonly references: NonEmpty<
    Pick<Column, typeof ColumnTypeId | "table" | "key" | "name">
  >;
  readonly onDelete?: ForeignKeyAction;
  readonly onUpdate?: ForeignKeyAction;
}

interface Index<Key extends string> {
  readonly columns: NonEmpty<Key>;
  readonly name?: string;
  readonly unique?: boolean;
}

interface TableConstraints<Key extends string> {
  readonly primaryKey?: Key | NonEmpty<Key>;
  readonly foreignKeys?: readonly ForeignKey<Key>[];
  readonly unique?: readonly NonEmpty<Key>[];
  readonly indexes?: readonly Index<Key>[];
}

export interface TableOptions<
  Key extends string = string,
> extends TableConstraints<Key> {
  readonly columns?: Readonly<Record<string, ColumnOptions | undefined>>;
  readonly naming?: ColumnNaming;
}

type LegacyTableOptions<Key extends string> = TableOptions<Key> & {
  readonly columns?: Readonly<
    Record<
      string,
      (ColumnOptions & { readonly nativeType?: undefined }) | undefined
    >
  >;
};

type ColumnSetting<Options, Key extends string | number> = Options extends {
  readonly columns: infer Settings;
}
  ? Settings extends Readonly<Record<`${Key}`, infer Setting>>
    ? string extends keyof Settings
      ? undefined
      : number extends keyof Settings
        ? undefined
        : Setting
    : undefined
  : undefined;

type EncodedField<Fields, Key extends PropertyKey> = Fields extends unknown
  ? OptionValue<
      SettingsByColumnKey<Fields>,
      `${Extract<Key, string | number>}`
    > extends infer Field
    ? Field extends Schema.Constraint
      ? Field["Encoded"]
      : never
    : never
  : never;

type IncompatibleBinding<Bind, Encoded> = Bind extends (
  value: infer Input
) => infer _Output
  ? [Exclude<Encoded, null>] extends [Input]
    ? never
    : true
  : never;

type IncompatibleNativeBinding<Setting, Encoded> = {
  [D in SqlDialect]: IncompatibleBinding<
    OptionValue<OptionValue<OptionValue<Setting, "nativeType">, D>, "bind">,
    Encoded
  >;
}[SqlDialect];

type ColumnOptionsCheck<Fields, Options, Encodings = Fields> = Options extends {
  readonly columns: infer Settings;
}
  ? string extends keyof Settings
    ? unknown
    :
          | Exclude<keyof Settings, KeyOf<Fields> | ColumnKey<Fields>>
          | {
              [Key in keyof Settings]-?:
                | ConflictingSqlTypeDialects<Settings[Key]>
                | IncompatibleNativeBinding<
                    Settings[Key],
                    EncodedField<Encodings, Key>
                  >;
            }[keyof Settings] extends never
      ? unknown
      : never
  : unknown;

type WriteFields<
  Fields extends Schema.Struct.Fields,
  Options,
  Update extends boolean,
> = {
  readonly [
    Key in KeyOf<Fields> as ColumnSetting<
      Options,
      Key
    > extends GeneratedColumnSetting
      ? never
      : Key
  ]: Update extends true
    ? Schema.optionalKey<Fields[Key]>
    : ColumnSetting<Options, Key> extends { readonly default: string }
      ? Schema.optionalKey<Fields[Key]>
      : Fields[Key];
};

export type RowSchema = Schema.Constraint & {
  readonly Encoded: object;
  readonly fields: Schema.Struct.Fields;
};

export interface TableSource<
  D extends SqlDialect = SqlDialect,
> extends DialectSource<D> {
  readonly [TableTypeId]: true;
  readonly alias?: string;
  readonly c: Readonly<Record<string, Column>>;
  readonly identifier: QualifiedName;
  readonly name: string;
  readonly insert: RowSchema;
  readonly select: RowSchema;
  readonly update: RowSchema;
  readonly decodeRow: (
    row: SqlConnection.Row
  ) => Effect.Effect<unknown, Schema.SchemaError, unknown>;
}

export const isTableSource = (value: unknown): value is TableSource =>
  Predicate.hasProperty(value, TableTypeId) && value[TableTypeId] === true;

type AliasedColumns<Source extends TableSource, Alias extends string> = {
  readonly [Key in keyof Source["c"]]: Source["c"][Key] extends Column
    ? AliasedColumn<Source["c"][Key], Alias>
    : never;
};

export type AliasedColumn<C extends Column, Alias extends string> = Column<
  { readonly name: Alias },
  C["key"],
  C["schema"],
  C["nullable"],
  undefined,
  MissingColumnDialect<C>,
  C["nativeType"]
> &
  (C extends { readonly nativeType: SqlTypeDeclaration }
    ? Pick<C, "nativeType">
    : unknown);

interface AliasedTable<
  Source extends TableSource,
  Alias extends string,
> extends TableSource<Exclude<SqlDialect, MissingSourceDialect<Source>>> {
  readonly alias: Alias;
  readonly name: Alias;
  readonly c: AliasedColumns<Source, Alias>;
  readonly insert: Source["insert"];
  readonly select: Source["select"];
  readonly update: Source["update"];
  readonly decodeRow: Source["decodeRow"];
}

export function alias<
  const Source extends TableSource,
  const Alias extends string,
>(source: Source, name: Alias): AliasedTable<Source, Alias>;
export function alias(source: TableSource, name: string) {
  validateIdentifier(name);
  const qualifier = Object.freeze({ name });

  const c = Object.fromEntries(
    Object.entries(source.c).map(([key, column]) => [
      key,
      Object.freeze({ ...column, [ColumnTypeId]: undefined, table: qualifier }),
    ])
  );

  return Object.freeze<TableSource>({
    [TableTypeId]: true,
    alias: name,
    c: Object.freeze(c),
    decodeRow: source.decodeRow,
    identifier: source.identifier,
    insert: source.insert,
    name,
    select: source.select,
    update: source.update,
  });
}

type ModelInput = Pick<
  VariantStruct<VariantStruct.Fields>,
  typeof TypeId | "pipe"
>;

type ModelVariant<
  VariantName extends "select" | "insert" | "update",
  M extends ModelInput,
> = Variant<VariantName, VariantStruct<M[typeof TypeId]>>;

type ModelSelect<M extends ModelInput> = M extends RowSchema
  ? M
  : ModelVariant<"select", M>;

type ModelColumns<
  Select extends RowSchema,
  Insert extends RowSchema,
  Update extends RowSchema,
> = Select["fields"] &
  Omit<Insert["fields"], keyof Select["fields"]> &
  Omit<Update["fields"], keyof (Select["fields"] & Insert["fields"])>;

type ModelTableFields<M extends ModelInput> = ModelColumns<
  ModelSelect<M>,
  ModelVariant<"insert", M>,
  ModelVariant<"update", M>
>;

type ModelVariantFields<M extends ModelInput> =
  | ModelSelect<M>["fields"]
  | ModelVariant<"insert", M>["fields"]
  | ModelVariant<"update", M>["fields"];

function resolveName<const Name extends TableName>(
  name: Name
): ResolvedName<Name>;
function resolveName(name: TableName) {
  return Object.freeze(Predicate.isString(name) ? { name } : { ...name });
}

const validateIdentifier = (identifier: string) => {
  if (!isValidSqlIdentifier(identifier)) {
    throw new TypeError("SQL identifiers must be non-empty and contain no NUL");
  }
};

export const projectionColumn = (
  source: string,
  key: string,
  name: string,
  schema: Schema.Constraint,
  native?: SqlTypeUsage
) => {
  const storage = inferColumnStorage(schema.ast);

  return Object.freeze<Column>({
    [ColumnTypeId]: undefined,
    generated: false,
    key,
    name,
    nullable: storage.nullable,
    schema,
    nativeType: native?.declaration,
    sqlType: native?.sqlType ?? storage.sqlType,
    table: Object.freeze({ name: source }),
  });
};

export { validateIdentifier };

const fieldEntries = (fields: Schema.Struct.Fields) => {
  if (
    Object.getOwnPropertySymbols(fields).some(
      (symbol) =>
        Object.getOwnPropertyDescriptor(fields, symbol)?.enumerable === true
    )
  ) {
    throw new TypeError("SQL table fields must use string or numeric keys");
  }

  return Object.entries(fields);
};

const columnSqlTypes = (
  inferred: SqlTypes,
  override: ColumnOptions["sqlType"],
  native: ColumnOptions["nativeType"],
  qualifiedKey: string
) => {
  const resolve = (dialect: SqlDialect) => {
    const descriptor = native?.[dialect];

    const fallback = Predicate.isString(override)
      ? override
      : override?.[dialect];

    if (descriptor !== undefined && fallback !== undefined) {
      throw new TypeError(
        `Conflicting SQL types for ${qualifiedKey}; put its ${dialect} DDL in nativeType`
      );
    }

    return resolveSqlType(
      inferred[dialect],
      fallback,
      descriptor === undefined ? undefined : renderSqlType(descriptor, dialect),
      native !== undefined
    );
  };

  return Object.freeze({
    pg: resolve("pg"),
    sqlite: resolve("sqlite"),
    mysql: resolve("mysql"),
  });
};

function makeColumns<
  Name extends QualifiedName,
  Fields extends Schema.Struct.Fields,
  Options extends TableOptions | undefined,
>(
  table: Name,
  fields: Fields,
  naming: ColumnNaming | undefined,
  options: Options | undefined
): {
  readonly byKey: Columns<Name, Fields, Options>;
  readonly columns: readonly Column[];
};
function makeColumns(
  table: QualifiedName,
  fields: Schema.Struct.Fields,
  naming: ColumnNaming | undefined,
  options: TableOptions | undefined
) {
  validateIdentifier(table.name);

  if (table.schema !== undefined) {
    validateIdentifier(table.schema);
  }

  const settings = new Map(Object.entries(options?.columns ?? {}));

  const columns: readonly Column[] = fieldEntries(fields).map(
    ([key, schema]) => {
      const column = settings.get(key);
      settings.delete(key);
      const { nullable, sqlType } = inferColumnStorage(schema.ast);
      const name = column?.name ?? columnName(key, options?.naming ?? naming);
      validateIdentifier(name);
      const declaration = column?.nativeType;

      const nativeType =
        declaration === undefined ? undefined : defineSqlType(declaration);

      const metadata: Mutable<Column> = {
        [ColumnTypeId]: table.schema,
        default: column?.default,
        generated: isGenerated(column),
        key,
        name,
        nullable,
        schema,
        sqlType: columnSqlTypes(
          sqlType,
          column?.sqlType,
          nativeType,
          `${table.name}.${key}`
        ),
        table,
      };

      if (nativeType !== undefined) {
        metadata.nativeType = nativeType;
      }

      if (column?.autoIncrement === true) {
        metadata.autoIncrement = true;
      }

      definitionColumns.add(metadata);

      return Object.freeze(metadata);
    }
  );

  if (settings.size > 0) {
    throw new TypeError(
      `Unknown SQL table fields: ${[...settings.keys()].join(", ")}`
    );
  }

  if (hasDuplicateColumnNames(columns.map((column) => column.name))) {
    throw new TypeError(
      `Duplicate physical column name in table ${table.name}`
    );
  }

  const byKey = Object.freeze(
    Object.fromEntries(columns.map((column) => [column.key, column]))
  );

  return { byKey, columns };
}

const copyKeys = <T>([first, ...rest]: NonEmpty<T>) =>
  Object.freeze([first, ...rest] as const);

const validateForeignKeyTargetColumns = (
  columnCount: number,
  references: readonly ForeignKey["references"][number][]
) => {
  const [first] = references;

  if (first === undefined) {
    throw new TypeError(
      "Foreign keys must reference at least one target column"
    );
  }

  if (!foreignKeyTargetsMatch(references, columnCount, first.table)) {
    throw new TypeError(
      "Foreign keys must reference the same number of columns in one table"
    );
  }

  if (hasDuplicateColumnNames(references.map(({ name }) => name))) {
    throw new TypeError(
      "Foreign keys must reference distinct columns of the target table"
    );
  }
};

export const validateForeignKeyReferences = (
  columnCount: number,
  references: readonly ForeignKey["references"][number][]
) => {
  if (!references.every((reference) => definitionColumns.has(reference))) {
    throw new TypeError(
      "Foreign keys must reference columns from a table definition"
    );
  }

  validateForeignKeyTargetColumns(columnCount, references);
};

const makeConstraints = <Key extends string>(
  keys: ReadonlySet<string>,
  options: TableOptions<Key> | undefined
) => {
  const { primaryKey, foreignKeys, unique, indexes } = options ?? {};

  const constraints: Mutable<TableConstraints<Key>> = {};

  const validate = (columns: NonEmpty<Key>) => {
    if (
      columns.length === 0 ||
      columns.some((key) => !keys.has(key)) ||
      hasDuplicateColumnNames(columns)
    ) {
      throw new TypeError(
        "SQL constraints must refer to distinct fields of the table"
      );
    }

    return copyKeys(columns);
  };

  if (primaryKey !== undefined) {
    constraints.primaryKey = Predicate.isString(primaryKey)
      ? validate([primaryKey])[0]
      : validate(primaryKey);
  }

  if (foreignKeys !== undefined) {
    constraints.foreignKeys = Object.freeze(
      foreignKeys.map(({ columns, references, onDelete, onUpdate }) => {
        validateForeignKeyTargetColumns(columns.length, references);

        if (
          (onDelete !== undefined && !isForeignKeyAction(onDelete)) ||
          (onUpdate !== undefined && !isForeignKeyAction(onUpdate))
        ) {
          throw new TypeError("Unsupported foreign key action");
        }

        const foreignKey: Mutable<ForeignKey<Key>> = {
          columns: validate(columns),
          references: copyKeys(references),
        };

        if (onDelete !== undefined) {
          foreignKey.onDelete = onDelete;
        }

        if (onUpdate !== undefined) {
          foreignKey.onUpdate = onUpdate;
        }

        return Object.freeze(foreignKey);
      })
    );
  }

  if (unique !== undefined) {
    constraints.unique = Object.freeze(unique.map(validate));
  }

  if (indexes !== undefined) {
    constraints.indexes = Object.freeze(
      indexes.map((index) => {
        if (index.name !== undefined) {
          validateIdentifier(index.name);
        }

        return Object.freeze({ ...index, columns: validate(index.columns) });
      })
    );
  }

  return Object.freeze(constraints);
};

const remapRow = (
  entries: readonly (readonly [string, unknown])[],
  names: ReadonlyMap<string, string>
) => {
  const result: [string, unknown][] = [];

  for (const [key, value] of entries) {
    const name = names.get(key);

    if (name !== undefined) {
      result.push([name, value]);
    }
  }

  return Object.fromEntries(result);
};

export interface DefinedTable<
  Name extends QualifiedName,
  Fields extends Schema.Struct.Fields,
  Select extends RowSchema,
  Insert extends RowSchema,
  Update extends RowSchema,
  Options,
> extends Omit<
  TableSource<
    Exclude<
      SqlDialect,
      MissingColumnDialect<
        Columns<Name, Fields, Options>[keyof Columns<Name, Fields, Options>]
      >
    >
  >,
  "alias"
> {
  readonly c: Columns<Name, Fields, Options>;
  readonly constraints: TableConstraints<ColumnKey<Fields>>;
  readonly identifier: Name;
  readonly name: Name["name"];
  readonly select: Select;
  readonly insert: Insert;
  readonly update: Update;
  readonly decodeRow: (
    row: Parameters<ReturnType<typeof Schema.decodeUnknownEffect<Select>>>[0]
  ) => Effect.Effect<
    Select["Type"],
    Schema.SchemaError,
    Select["DecodingServices"]
  >;
  readonly encodeInsert: (
    row: Insert["Type"]
  ) => Effect.Effect<
    ReturnType<typeof remapRow>,
    Schema.SchemaError,
    Insert["EncodingServices"]
  >;
  readonly encodeUpdate: (
    row: Update["Type"]
  ) => Effect.Effect<
    ReturnType<typeof remapRow>,
    Schema.SchemaError,
    Update["EncodingServices"]
  >;
  readonly selectRows: (
    statement: Statement.Statement<unknown>
  ) => Effect.Effect<
    Select["Type"][],
    SqlError.SqlError | Schema.SchemaError,
    Select["DecodingServices"]
  >;
}

const makeTable = <
  Name extends QualifiedName,
  Fields extends Schema.Struct.Fields,
  Select extends RowSchema,
  Insert extends RowSchema,
  Update extends RowSchema,
  Options extends TableOptions<ColumnKey<Fields>> | undefined,
>(
  name: Name,
  fields: Fields,
  select: Select,
  insert: Insert,
  update: Update,
  naming: ColumnNaming | undefined,
  options: Options | undefined
) => {
  const tableName: Name["name"] = name.name;

  const { byKey, columns } = makeColumns<Name, Fields, Options>(
    name,
    fields,
    naming,
    options
  );

  const physicalKeys = new Map(
    columns.map((column) => [column.key, column.name])
  );

  const logicalKeys = new Map(
    columns.map((column) => [column.name, column.key])
  );

  const constraints = makeConstraints(new Set(physicalKeys.keys()), options);

  const decode = Schema.decodeUnknownEffect(select);

  const decodeRow = (row: Parameters<typeof decode>[0]) =>
    decode(
      Predicate.isObject(row) ? remapRow(Object.entries(row), logicalKeys) : row
    );

  const encode = <SchemaType extends RowSchema>(schema: SchemaType) => {
    const encodeEffect = Schema.encodeEffect(schema);

    return (row: SchemaType["Type"]) =>
      Effect.map(encodeEffect(row), (encoded) =>
        remapRow(Object.entries(encoded), physicalKeys)
      );
  };

  const table: DefinedTable<Name, Fields, Select, Insert, Update, Options> =
    Object.freeze({
      [TableTypeId]: true as const,
      c: byKey,
      constraints,
      decodeRow,
      encodeInsert: encode(insert),
      encodeUpdate: encode(update),
      identifier: name,
      name: tableName,
      select,
      selectRows: (statement: Statement.Statement<unknown>) =>
        flatMap(statement.withoutTransform, (rows) =>
          forEach(rows, (row) => decodeRow(row))
        ),
      insert,
      update,
    });

  return table;
};

function writeFields<
  Fields extends Schema.Struct.Fields,
  Options extends TableOptions | undefined,
  Update extends boolean,
>(
  fields: Fields,
  options: Options | undefined,
  update: Update
): WriteFields<Fields, Options, Update>;
function writeFields(
  fields: Schema.Struct.Fields,
  options: TableOptions | undefined,
  update: boolean
) {
  const entries: [string, Schema.Constraint][] = [];
  const settings = new Map(Object.entries(options?.columns ?? {}));

  for (const [key, schema] of fieldEntries(fields)) {
    const setting = settings.get(key);

    if (!isGenerated(setting)) {
      entries.push([
        key,
        update || setting?.default !== undefined
          ? Schema.optionalKey(schema)
          : schema,
      ]);
    }
  }

  return Object.fromEntries(entries);
}

function plainInsert<
  Fields extends Schema.Struct.Fields,
  Options extends TableOptions | undefined,
>(
  schema: Schema.Struct<Fields>,
  options: Options | undefined
): Schema.Struct<WriteFields<Fields, Options, false>>;
function plainInsert(
  schema: Schema.Struct<Schema.Struct.Fields>,
  options: TableOptions | undefined
) {
  const hasWriteMetadata = Object.values(options?.columns ?? {}).some(
    (column) => isGenerated(column) || column?.default !== undefined
  );

  if (!hasWriteMetadata) {
    return schema;
  }

  const insertFields = writeFields(schema.fields, options, false);
  const { checks, propertySignatures } = schema.ast;

  if (
    checks !== undefined &&
    (Object.keys(insertFields).length !== propertySignatures.length ||
      propertySignatures.some(
        ({ name, type }) =>
          Predicate.isSymbol(name) ||
          !Object.hasOwn(insertFields, name) ||
          insertFields[name]?.ast !== type
      ))
  ) {
    throw new TypeError(
      "Generated columns and database defaults cannot reshape a plain struct insert with whole-row checks"
    );
  }

  return schema.mapFields(() => insertFields, { unsafePreserveChecks: true });
}

function modelVariants<M extends ModelInput>(
  model: M
): {
  readonly select: ModelSelect<M>;
  readonly insert: ModelVariant<"insert", M>;
  readonly update: ModelVariant<"update", M>;
};
function modelVariants(model: ModelInput) {
  return {
    select: Model.extract(model, "select"),
    insert: "insert" in model ? model.insert : Model.extract(model, "insert"),
    update: "update" in model ? model.update : Model.extract(model, "update"),
  };
}

function modelFields<
  Select extends RowSchema,
  Insert extends RowSchema,
  Update extends RowSchema,
>(
  select: Select,
  insert: Insert,
  update: Update
): ModelColumns<Select, Insert, Update>;
function modelFields(select: RowSchema, insert: RowSchema, update: RowSchema) {
  const entries = new Map(fieldEntries(select.fields));

  for (const [key, field] of [
    ...fieldEntries(insert.fields),
    ...fieldEntries(update.fields),
  ]) {
    if (!entries.has(key)) {
      entries.set(key, field);
    }
  }

  return Object.fromEntries(entries);
}

const optionalFields: <Fields extends Schema.Struct.Fields>(
  fields: Fields
) => { readonly [Key in keyof Fields]: Schema.optionalKey<Fields[Key]> } =
  Struct.map(Schema.optionalKey);

type SchemaTable<
  Name extends TableName,
  Fields extends Schema.Struct.Fields,
  Options,
> = DefinedTable<
  ResolvedName<Name>,
  Fields,
  Schema.Struct<Fields>,
  Schema.Struct<WriteFields<Fields, Options, false>>,
  Schema.Struct<WriteFields<Fields, Options, true>>,
  Options
>;

type ModelTable<
  Name extends TableName,
  M extends ModelInput,
  Options,
> = DefinedTable<
  ResolvedName<Name>,
  ModelTableFields<M>,
  ModelSelect<M>,
  ModelVariant<"insert", M>,
  Schema.Struct<{
    readonly [
      Key in keyof ModelVariant<"update", M>["fields"]
    ]: Schema.optionalKey<ModelVariant<"update", M>["fields"][Key]>;
  }>,
  Options
>;

const tableFactory = (naming?: ColumnNaming) => {
  function fromSchema<
    const Name extends TableName,
    Fields extends Schema.Struct.Fields,
  >(
    name: Name,
    schema: Schema.Struct<Fields>
  ): SchemaTable<Name, Fields, undefined>;

  function fromSchema<
    const Name extends TableName,
    Fields extends Schema.Struct.Fields,
    const Options extends TableOptions<NoInfer<ColumnKey<Fields>>> | undefined =
      | LegacyTableOptions<NoInfer<ColumnKey<Fields>>>
      | undefined,
  >(
    name: Name,
    schema: Schema.Struct<Fields>,
    options: Options & ColumnOptionsCheck<Fields, NoInfer<Options>>
  ): SchemaTable<Name, Fields, Options>;

  function fromSchema<
    const Name extends TableName,
    Fields extends Schema.Struct.Fields,
    const Options extends TableOptions<NoInfer<ColumnKey<Fields>>> | undefined =
      | TableOptions<NoInfer<ColumnKey<Fields>>>
      | undefined,
  >(
    name: Name,
    schema: Schema.Struct<Fields>,
    ...options:
      | (undefined extends Options ? [] : never)
      | [options: Options & ColumnOptionsCheck<Fields, NoInfer<Options>>]
  ): SchemaTable<Name, Fields, Options>;

  function fromSchema<
    Name extends TableName,
    Fields extends Schema.Struct.Fields,
    Options extends TableOptions<ColumnKey<Fields>> | undefined,
  >(name: Name, schema: Schema.Struct<Fields>, options?: Options) {
    const insert = plainInsert<Fields, Options>(schema, options);

    const update = schema.mapFields((fields) =>
      writeFields<Fields, Options, true>(fields, options, true)
    );

    return makeTable<
      ResolvedName<Name>,
      Fields,
      typeof schema,
      typeof insert,
      typeof update,
      Options
    >(
      resolveName(name),
      schema.fields,
      schema,
      insert,
      update,
      naming,
      options
    );
  }

  function fromModel<
    const Name extends TableName,
    M extends ModelInput,
    const Options extends
      | TableOptions<NoInfer<ColumnKey<ModelTableFields<M>>>>
      | undefined =
      | LegacyTableOptions<NoInfer<ColumnKey<ModelTableFields<M>>>>
      | undefined,
  >(
    name: Name,
    model: M,
    options: Options &
      ColumnOptionsCheck<
        ModelTableFields<M>,
        NoInfer<Options>,
        ModelVariantFields<M>
      >
  ): ModelTable<Name, M, Options>;

  function fromModel<
    const Name extends TableName,
    M extends ModelInput,
    const Options extends
      | TableOptions<NoInfer<ColumnKey<ModelTableFields<M>>>>
      | undefined =
      | TableOptions<NoInfer<ColumnKey<ModelTableFields<M>>>>
      | undefined,
  >(
    name: Name,
    model: M,
    options: Options &
      ColumnOptionsCheck<
        ModelTableFields<M>,
        NoInfer<Options>,
        ModelVariantFields<M>
      >
  ): ModelTable<Name, M, Options>;

  function fromModel<const Name extends TableName, M extends ModelInput>(
    name: Name,
    model: M
  ): ModelTable<Name, M, undefined>;

  function fromModel<
    Name extends TableName,
    M extends ModelInput,
    Options extends TableOptions<ColumnKey<ModelTableFields<M>>> | undefined,
  >(name: Name, model: M, options?: Options) {
    const { select, insert, update } = modelVariants(model);
    const fields = modelFields(select, insert, update);
    const optionalUpdate = update.mapFields(optionalFields);

    return makeTable<
      ResolvedName<Name>,
      typeof fields,
      typeof select,
      typeof insert,
      typeof optionalUpdate,
      Options
    >(
      resolveName(name),
      fields,
      select,
      insert,
      optionalUpdate,
      naming,
      options
    );
  }

  return { fromSchema, fromModel };
};

export const Table = { ...tableFactory(), withNaming: tableFactory };
