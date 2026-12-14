import { Predicate } from "effect";
import type { Statement } from "effect/sql";

import type { SqlTypes } from "./column-storage.ts";
import {
  isValidSqlTypeExpression,
  isValidSqlTypeModifier,
} from "./ddl-invariants.ts";
import type { SqlDialect } from "./kernel/compile.ts";
import {
  isValidSqlIdentifier,
  quoteWithDoubledDelimiter,
} from "./kernel/invariants.ts";
import type { Column } from "./table.ts";

export type SqlTypeName = string | readonly [string, ...string[]];

declare abstract class SqlTypeBinding {
  abstract bind(
    value: Statement.Parameter["value"]
  ): Statement.Parameter["value"];
}

export interface SqlTypeDescriptor<Raw = Statement.Fragment> {
  /** A dialect type name, or a path whose identifiers are quoted separately. */
  readonly name: SqlTypeName;
  readonly modifiers?: readonly number[];
  readonly array?: boolean;
  /** Trusted SQL for the entire column type expression. */
  readonly ddl?: string;
  readonly castTarget?: Raw;
  readonly bind?: SqlTypeBinding["bind"];
  /** Transform a SQL result before decoding. The MariaDB NULL guard can evaluate computed RETURNING inputs twice. */
  readonly read?: (column: Statement.Fragment) => Statement.Fragment;
  /** Native infix operators and additional right operand type names they accept. */
  readonly operators?: Readonly<Record<string, readonly SqlTypeName[]>>;
}

export type SqlTypeDeclaration<Raw = Statement.Fragment> = Readonly<
  Partial<Record<SqlDialect, SqlTypeDescriptor<Raw>>>
>;

export type DeclaredSqlTypeDialects<Native extends SqlTypeDeclaration> =
  keyof Native &
    {
      [D in SqlDialect]: [Native] extends [
        Readonly<Record<D, SqlTypeDescriptor>>,
      ]
        ? D
        : never;
    }[SqlDialect];

export type IncompatibleBinding<Descriptor, Encoded> = Descriptor extends {
  readonly bind?: infer Bind;
}
  ? IncompatibleBinder<Bind, Encoded>
  : never;

type IncompatibleBinder<Bind, Encoded> = Bind extends (
  value: infer Input
) => infer _Output
  ? [Exclude<Encoded, null>] extends [Input]
    ? never
    : true
  : never;

type FrozenNames<Names extends readonly SqlTypeName[]> = {
  readonly [Index in keyof Names]: Readonly<Names[Index]>;
};

type FrozenOperators<Operators> =
  Operators extends Readonly<Record<string, readonly SqlTypeName[]>>
    ? { readonly [Op in keyof Operators]: FrozenNames<Operators[Op]> }
    : Operators;

type FrozenDescriptor<Descriptor> = Descriptor extends SqlTypeDescriptor
  ? {
      readonly [
        Key in keyof Descriptor as Key extends keyof SqlTypeDescriptor
          ? Key
          : never
      ]: Key extends "name" | "modifiers"
        ? Readonly<Descriptor[Key]>
        : Key extends "operators"
          ? FrozenOperators<Descriptor[Key]>
          : Descriptor[Key];
    }
  : Descriptor;

export type FrozenSqlType<Definition> = {
  readonly [
    Dialect in keyof Definition as Dialect extends SqlDialect ? Dialect : never
  ]: FrozenDescriptor<Definition[Dialect]>;
};

export const sqlDialects: readonly SqlDialect[] = ["pg", "sqlite", "mysql"];

export interface SqlTypeUsage<Raw = Statement.Fragment> {
  readonly declaration: SqlTypeDeclaration<Raw>;
  readonly sqlType: SqlTypes;
}

export const nativeColumnType: (column: Column) => SqlTypeUsage | undefined = (
  column
) => {
  const declaration = column.nativeType;

  return declaration === undefined
    ? undefined
    : { declaration, sqlType: column.sqlType };
};

export const nativeDialects = ({ sqlType }: SqlTypeUsage<unknown>) =>
  sqlDialects.filter((dialect) => (sqlType[dialect]?.trim() ?? "") !== "");

export const bindSqlType = (
  value: Statement.Parameter["value"],
  descriptor: SqlTypeDescriptor<unknown> | undefined
) =>
  value === null || descriptor?.bind === undefined
    ? value
    : descriptor.bind(value);

const sameSqlTypeName = (left: SqlTypeName, right: SqlTypeName) =>
  Predicate.isString(left)
    ? Predicate.isString(right) && left.toLowerCase() === right.toLowerCase()
    : !Predicate.isString(right) &&
      left.length === right.length &&
      left.every((part, index) => right[index] === part);

export const sameNativeSqlType = (
  left: SqlTypeDescriptor<unknown> | undefined,
  right: SqlTypeDescriptor<unknown> | undefined
) =>
  left === undefined || right === undefined
    ? left === right
    : (left.array === true) === (right.array === true) &&
      sameSqlTypeName(left.name, right.name);

export const supportsNativeOperator = (
  operator: string,
  left: SqlTypeDescriptor<unknown> | undefined,
  right: SqlTypeDescriptor<unknown> | undefined
) => {
  const additional = left?.operators?.[operator];

  return (
    left !== undefined &&
    right !== undefined &&
    additional !== undefined &&
    (left.array === true) === (right.array === true) &&
    [left.name, ...additional].some((name) => sameSqlTypeName(name, right.name))
  );
};

const snapshotName = (name: SqlTypeName) =>
  Predicate.isString(name)
    ? name
    : Object.freeze<readonly [string, ...string[]]>([...name]);

const snapshotDescriptor = (descriptor: SqlTypeDescriptor) => {
  const { name, modifiers, array, ddl, castTarget, bind, read, operators } =
    descriptor;

  return Object.freeze({
    name: snapshotName(name),
    modifiers:
      modifiers === undefined ? undefined : Object.freeze([...modifiers]),
    array,
    ddl,
    castTarget,
    operators:
      operators === undefined
        ? undefined
        : Object.freeze(
            Object.fromEntries(
              Object.entries(operators).map(([operator, names]) => [
                operator,
                Object.freeze(names.map(snapshotName)),
              ])
            )
          ),
    bind: Object.hasOwn(descriptor, "bind") ? bind : bind?.bind(descriptor),
    read: Object.hasOwn(descriptor, "read") ? read : read?.bind(descriptor),
  } satisfies SqlTypeDescriptor);
};

/** Define trusted, application-owned SQL types and their dialect-specific DDL. */
export function defineSqlType<const Definition extends SqlTypeDeclaration>(
  definition: Definition & Record<Exclude<keyof Definition, SqlDialect>, never>
): FrozenSqlType<Definition>;
export function defineSqlType(definition: SqlTypeDeclaration) {
  return Object.freeze(
    Object.fromEntries(
      sqlDialects.flatMap<readonly [SqlDialect, SqlTypeDescriptor | undefined]>(
        (dialect) => {
          if (!(dialect in definition)) {
            return [];
          }

          const descriptor = definition[dialect];

          return [
            [
              dialect,
              descriptor === undefined
                ? undefined
                : snapshotDescriptor(descriptor),
            ],
          ];
        }
      )
    )
  );
}

export const renderSqlType = (
  { name, modifiers, array, ddl }: SqlTypeDescriptor,
  dialect: SqlDialect
) => {
  const delimiter = dialect === "mysql" ? "`" : '"';

  const type = Predicate.isString(name)
    ? name
    : name
        .map((identifier) => {
          if (!isValidSqlIdentifier(identifier)) {
            throw new TypeError(
              "SQL type identifiers must be non-empty and contain no NUL"
            );
          }

          return quoteWithDoubledDelimiter(identifier, delimiter);
        })
        .join(".");

  if (!isValidSqlTypeExpression(type)) {
    throw new TypeError("SQL type names must be nonblank and contain no NUL");
  }

  if (
    modifiers !== undefined &&
    modifiers.some((modifier) => !isValidSqlTypeModifier(modifier))
  ) {
    throw new TypeError("SQL type modifiers must be nonnegative safe integers");
  }

  if (ddl !== undefined) {
    if (!isValidSqlTypeExpression(ddl)) {
      throw new TypeError("SQL type DDL must be nonblank and contain no NUL");
    }

    return ddl;
  }

  const suffix =
    modifiers === undefined || modifiers.length === 0
      ? ""
      : `(${modifiers.join(",")})`;

  return `${type}${suffix}${array === true ? "[]" : ""}`;
};

export const nativeResultType: (
  declaration: SqlTypeDeclaration,
  available?: readonly SqlDialect[]
) => SqlTypeUsage = (declaration, available = sqlDialects) => {
  const render = (dialect: SqlDialect) => {
    const descriptor = declaration[dialect];

    return descriptor !== undefined && available.includes(dialect)
      ? renderSqlType(descriptor, dialect)
      : undefined;
  };

  return {
    declaration,
    sqlType: {
      pg: render("pg"),
      sqlite: render("sqlite"),
      mysql: render("mysql"),
    },
  };
};
