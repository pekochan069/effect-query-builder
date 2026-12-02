import { Predicate } from "effect";
import type { Statement } from "effect/sql";

import {
  isValidSqlTypeExpression,
  isValidSqlTypeModifier,
} from "./ddl-invariants.ts";
import type { SqlDialect } from "./kernel/compile.ts";
import {
  isValidSqlIdentifier,
  quoteWithDoubledDelimiter,
} from "./kernel/invariants.ts";

export interface SqlTypeDescriptor {
  /** A dialect type name, or a path whose identifiers are quoted separately. */
  readonly name: string | readonly [string, ...string[]];
  readonly modifiers?: readonly number[];
  readonly array?: boolean;
  /** Trusted SQL for the entire column type expression. */
  readonly ddl?: string;
  readonly castTarget?: Statement.Fragment;
  readonly bind?: (value: never) => Statement.Parameter["value"];
  readonly read?: (column: Statement.Fragment) => Statement.Fragment;
}

export type SqlTypeDeclaration = Readonly<
  Partial<Record<SqlDialect, SqlTypeDescriptor>>
>;

type FrozenDescriptor<Descriptor> = Descriptor extends SqlTypeDescriptor
  ? {
      readonly [
        Key in keyof Descriptor as Key extends keyof SqlTypeDescriptor
          ? Key
          : never
      ]: Key extends "name" | "modifiers"
        ? Readonly<Descriptor[Key]>
        : Descriptor[Key];
    }
  : Descriptor;

export type FrozenSqlType<Definition> = {
  readonly [
    Dialect in keyof Definition as Dialect extends SqlDialect ? Dialect : never
  ]: FrozenDescriptor<Definition[Dialect]>;
};

const dialects: readonly SqlDialect[] = ["pg", "sqlite", "mysql"];

const snapshotDescriptor = (descriptor: SqlTypeDescriptor) => {
  const { name, modifiers, array, ddl, castTarget, bind, read } = descriptor;

  return Object.freeze({
    name: Predicate.isString(name)
      ? name
      : Object.freeze<readonly [string, ...string[]]>([...name]),
    modifiers:
      modifiers === undefined ? undefined : Object.freeze([...modifiers]),
    array,
    ddl,
    castTarget,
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
      dialects.flatMap<readonly [SqlDialect, SqlTypeDescriptor | undefined]>(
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
