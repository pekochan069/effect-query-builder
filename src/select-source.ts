import { Predicate, Schema } from "effect";
import type { Effect } from "effect";
import type { SqlConnection, Statement } from "effect/sql";

import type {
  DialectSource,
  DialectSensitive,
  ExplicitDialect,
  MissingSourceDialect,
  NeedsExplicitDialect,
  NeedsDialectSensitivity,
} from "./dialect.ts";
import { setColumnResultSchema } from "./expression.ts";
import type {
  Expression,
  ExpressionDialect,
  ExpressionNativeType,
  ProjectedSqlValue,
  sqlNullOr,
  SqlValue,
} from "./expression.ts";
import type { SelectStatement } from "./kernel/ast.ts";
import type { SqlDialect } from "./kernel/compile.ts";
import type {
  IsOuter,
  ProjectionPlan,
  Selection,
} from "./select-projection.ts";
import type { SqlTypeDeclaration } from "./sql-type.ts";
import {
  alias as aliasTable,
  isTableSource,
  projectionColumn,
  validateIdentifier,
} from "./table.ts";
import type { AliasedColumn, Column, TableSource } from "./table.ts";

const DerivedTypeId = Symbol("effect-query-builder/DerivedSource");
declare const NativeReadTypeId: unique symbol;

type ProjectsNativeRead<Needed extends boolean> = true extends Needed
  ? { readonly [NativeReadTypeId]?: true }
  : unknown;

type StringKey<Key> = `${Extract<Key, number | string>}`;

type ScalarFields<P> = P extends TableSource
  ? Pick<P["c"], Extract<keyof P["c"], StringKey<keyof P["select"]["fields"]>>>
  : P extends DerivedSource
    ? P["c"]
    : {
        [
          K in keyof P as P[K] extends Column | Expression
            ? StringKey<K>
            : never
        ]: Extract<P[K], Column | Expression>;
      };

export type ScalarKey<P> = Extract<keyof ScalarFields<P>, string>;

export type NonScalarKey<P> = P extends TableSource
  ? never
  : P extends DerivedSource
    ? NonNullable<P[typeof DerivedTypeId]["nonScalarKeys"]>
    : Exclude<StringKey<keyof P>, ScalarKey<P>>;

type FieldSqlValue<P, Key extends ScalarKey<P>> =
  FieldSchema<P, Key> extends ProjectedSqlValue<infer Value>
    ? Value
    : SqlValue<ScalarFields<P>[Key]>;

export type ScalarValue<P, Key extends ScalarKey<P>> = FieldSqlValue<
  P,
  Key
> | null;

export type FieldSchema<
  P,
  Key extends ScalarKey<P>,
> = ScalarFields<P>[Key] extends Column | Expression
  ? ScalarFields<P>[Key]["schema"]
  : never;

export type NullableKeys<P, N extends string> = P extends unknown
  ? {
      [K in ScalarKey<P>]: null extends FieldSchema<P, K>["Encoded"]
        ? K
        : true extends IsOuter<ScalarFields<P>[K], N>
          ? K
          : never;
    }[ScalarKey<P>]
  : never;

export type ScalarNativeType<
  P,
  Key extends ScalarKey<P>,
> = ExpressionNativeType<ScalarFields<P>[Key]>;

type DescriptorReader<Descriptor> = Descriptor extends unknown
  ? "read" extends keyof Descriptor
    ? NonNullable<Descriptor["read"]>
    : never
  : never;

type HasReadHook<Declaration> = Declaration extends unknown
  ? [DescriptorReader<Declaration[keyof Declaration]>] extends [never]
    ? false
    : true
  : never;

type SourceNeedsRead<S extends Source> = S extends DerivedSource
  ? typeof NativeReadTypeId extends keyof S
    ? true
    : false
  : HasReadHook<ScalarNativeType<S, ScalarKey<S>>>;

type ItemNeedsRead<Item> = Item extends Source
  ? SourceNeedsRead<Item>
  : HasReadHook<ExpressionNativeType<Item>>;

export type ProjectionNeedsRead<P extends Selection> = P extends Source
  ? SourceNeedsRead<P>
  : ItemNeedsRead<P[keyof P]>;

type ProjectedNativeType<Native extends SqlTypeDeclaration> = [Native] extends [
  never,
]
  ? unknown
  : { readonly nativeType: Native };

type FieldValue<Row, Key extends string> = Key extends keyof NonNullable<Row>
  ? NonNullable<Row>[Key]
  : Key extends `${infer NumericKey extends number}`
    ? NonNullable<Row>[NumericKey & keyof NonNullable<Row>]
    : never;

type ProjectedSchema<
  P,
  Key extends ScalarKey<P>,
  Row,
  NullKeys extends string = never,
> = Schema.Constraint &
  ProjectedSqlValue<FieldSqlValue<P, Key>> & {
    readonly Type: FieldValue<Row, Key> | (null extends Row ? null : never);
    readonly Encoded:
      | FieldSchema<P, Key>["Encoded"]
      | (Key extends NullKeys ? null : never)
      | (null extends Row | FieldValue<Row, Key> ? null : never);
    readonly DecodingServices: FieldSchema<P, Key>["DecodingServices"];
    readonly EncodingServices: FieldSchema<P, Key>["EncodingServices"];
  };

export type ScalarSchema<P, Key extends ScalarKey<P>, Row> = ReturnType<
  typeof sqlNullOr<ProjectedSchema<P, Key, Row>>
>;

interface DerivedDefinition {
  readonly plan: ProjectionPlan;
  readonly relation:
    | { readonly kind: "cte"; readonly name: string }
    | {
        readonly kind: "subquery";
        readonly query: SelectStatement<Statement.Fragment>;
      };
}

export interface DerivedSource<
  Name extends string = string,
  Columns extends Readonly<Record<string, Column>> = Readonly<
    Record<string, Column>
  >,
  Row = unknown,
  R = unknown,
  Dialect extends SqlDialect = SqlDialect,
  NonScalarKeys extends string = string,
> extends DialectSource<Dialect> {
  readonly [DerivedTypeId]: DerivedDefinition & {
    readonly nonScalarKeys?: NonScalarKeys;
  };
  readonly name: Name;
  readonly c: Columns;
  readonly decodeRow: (
    row: SqlConnection.Row
  ) => Effect.Effect<Row, Schema.SchemaError, R>;
}

export type Source = TableSource | DerivedSource;

export type SourceDialect<T extends Source> = Exclude<
  SqlDialect,
  MissingSourceDialect<T>
>;

export type DerivedSelection<
  Name extends string,
  P extends Selection,
  Row,
  R,
  D extends SqlDialect,
  NullKeys extends string,
> = DerivedSource<
  Name,
  {
    readonly [K in ScalarKey<P>]: Column<
      { readonly name: Name },
      K,
      ProjectedSchema<P, K, Row, NullKeys>,
      boolean,
      undefined,
      Exclude<SqlDialect, ExpressionDialect<ScalarFields<P>[K]>>,
      ScalarNativeType<P, K>
    > &
      ProjectedNativeType<ScalarNativeType<P, K>>;
  },
  Row,
  R,
  D,
  NonScalarKey<P>
> &
  ProjectsNativeRead<ProjectionNeedsRead<P>>;

export const isDerivedSource = <T>(value: T): value is T & DerivedSource =>
  Predicate.hasProperty(value, DerivedTypeId);

export const derivedDefinition = (source: DerivedSource) =>
  source[DerivedTypeId];

export const isSource = (value: unknown): value is Source =>
  isTableSource(value) || isDerivedSource(value);

export const makeDerivedSource = (
  name: string,
  definition: DerivedDefinition
) => {
  validateIdentifier(name);

  const { plan } = definition;

  const c = Object.fromEntries(
    Object.entries(plan.fields).map(([key, field]) => {
      const column = projectionColumn(
        name,
        key,
        field.alias,
        field.nullable ? Schema.NullOr(field.schema) : field.schema,
        field.native
      );

      if (field.resultSchema !== undefined) {
        setColumnResultSchema(column, field.resultSchema);
      }

      return [key, column];
    })
  );

  return Object.freeze<DerivedSource>({
    [DerivedTypeId]: Object.freeze(definition),
    c: Object.freeze(c),
    decodeRow: plan.decode,
    name,
  });
};

type AliasedDerived<
  S extends DerivedSource,
  Name extends string,
> = DerivedSource<
  Name,
  {
    readonly [K in keyof S["c"]]: S["c"][K] extends Column
      ? AliasedColumn<S["c"][K], Name>
      : never;
  },
  Effect.Success<ReturnType<S["decodeRow"]>>,
  Effect.Services<ReturnType<S["decodeRow"]>>,
  SourceDialect<S>,
  NonScalarKey<S>
> &
  ExplicitDialect<NeedsExplicitDialect<S>> &
  DialectSensitive<NeedsDialectSensitivity<S>> &
  ProjectsNativeRead<SourceNeedsRead<S>>;

export function alias<const S extends DerivedSource, const Name extends string>(
  source: S,
  name: Name
): AliasedDerived<S, Name>;
export function alias<const S extends TableSource, const Name extends string>(
  source: S,
  name: Name
): ReturnType<typeof aliasTable<S, Name>>;
export function alias(source: Source, name: string) {
  return isDerivedSource(source)
    ? makeDerivedSource(name, derivedDefinition(source))
    : aliasTable(source, name);
}
