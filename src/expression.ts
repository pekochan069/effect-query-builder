import { Effect, Predicate, Schema, SchemaTransformation } from "effect";
import type { SchemaAST } from "effect";
import { Statement } from "effect/sql";

import { inferColumnStorage } from "./column-storage.ts";
import type {
  CheckDialect,
  DialectSensitive,
  ImplicitDialectExpression,
  NeedsDialectSensitivity,
} from "./dialect.ts";
import type { Expression as ExpressionNode } from "./kernel/ast.ts";
import type { SqlDialect } from "./kernel/compile.ts";
import { emptyLogicalIdentity } from "./kernel/invariants.ts";
import {
  bindSqlType,
  defineSqlType,
  nativeColumnType,
  nativeResultType,
  sqlDialects,
} from "./sql-type.ts";
import type {
  DeclaredSqlTypeDialects,
  IncompatibleBinding,
  SqlTypeDeclaration,
  SqlTypeName,
  SqlTypeUsage,
} from "./sql-type.ts";
import { isColumn } from "./table.ts";
import type { Column, MissingColumnDialect } from "./table.ts";

const ExpressionTypeId = Symbol("effect-query-builder/Expression");
const OrderingTypeId = Symbol("effect-query-builder/Ordering");
declare const ExpressionDialectTypeId: unique symbol;
declare const ExpressionSqlValueTypeId: unique symbol;
declare const ExpressionNativeTypeId: unique symbol;
declare const ProjectedSqlValueTypeId: unique symbol;
declare const UnknownSqlValue: unique symbol;

export interface Expression<
  S extends Schema.Constraint = Schema.Constraint,
  Refs extends Column = Column,
  Dialect extends SqlDialect = SqlDialect,
  Value = unknown,
  Native = unknown,
> {
  readonly [ExpressionTypeId]: true;
  readonly [ExpressionDialectTypeId]?: Dialect;
  readonly [ExpressionSqlValueTypeId]?: Value;
  readonly [ExpressionNativeTypeId]?: Native;
  readonly schema: S;
  readonly node: ExpressionNode<Statement.Fragment>;
  readonly references: readonly Refs[];
}

type ScalarExpression = Column | (Expression & ImplicitDialectExpression);

export type ExpressionInput = ScalarExpression | Statement.Fragment;

export type PredicateInput =
  | (Expression<Schema.Constraint & { readonly Type: boolean | null }> &
      ImplicitDialectExpression)
  | Statement.Fragment;

export interface Ordering<Input extends ExpressionInput = ExpressionInput> {
  readonly [OrderingTypeId]: true;
  readonly expression: Input;
  readonly direction: "asc" | "desc";
}

type InputReferences<Input> = Input extends Column
  ? Input
  : Input extends Expression<Schema.Constraint, infer Refs>
    ? Refs
    : never;

export type ExpressionReferences<Input> =
  Input extends Ordering<infer Item>
    ? InputReferences<Item>
    : InputReferences<Input>;

type ExcludedDialects<Input> =
  Input extends Ordering<infer Item>
    ? ExcludedDialects<Item>
    : Input extends Expression<Schema.Constraint, Column, infer Dialect>
      ? Exclude<SqlDialect, Dialect>
      : MissingColumnDialect<Input>;

export type ExpressionDialect<Input> = Exclude<
  SqlDialect,
  ExcludedDialects<Input>
>;

export type ExpressionDialectSensitivity<Input> =
  Input extends Ordering<infer Item>
    ? NeedsDialectSensitivity<Item>
    : NeedsDialectSensitivity<Input>;

type Scalar =
  | string
  | number
  | bigint
  | boolean
  | Date
  | Uint8Array
  | Int8Array;

type Operand = ScalarExpression | Scalar;

type Node = ExpressionNode<Statement.Fragment>;

type Operator = Extract<Node, { kind: "binary" }>["operator"];

export type ExpressionNativeType<Input> = Input extends {
  readonly nativeType: infer Native extends SqlTypeDeclaration;
}
  ? Native
  : Input extends Expression<
        Schema.Constraint,
        Column,
        SqlDialect,
        unknown,
        infer Native
      >
    ? Extract<Native, SqlTypeDeclaration>
    : never;

type Descriptor<
  Input,
  D extends SqlDialect,
> = D extends keyof ExpressionNativeType<Input>
  ? NonNullable<ExpressionNativeType<Input>[D]>
  : never;

type NativeName<Name> = Name extends string ? Lowercase<Name> : Name;

type NativeArray<D> = D extends { readonly array: true } ? true : false;

type SupportsNativeOperator<Op extends string, Left, Right> = Left extends {
  readonly name: infer Name extends SqlTypeName;
  readonly operators: Readonly<Record<Op, readonly SqlTypeName[]>>;
}
  ? Right extends { readonly name: infer Other extends SqlTypeName }
    ? NativeArray<Left> extends NativeArray<Right>
      ? NativeName<Other> extends NativeName<
          Name | Left["operators"][Op][number]
        >
        ? true
        : false
      : false
    : false
  : false;

type SupportsOperatorOnDialect<
  Op extends string,
  L,
  R,
  D extends SqlDialect,
  Legacy,
> = L extends unknown
  ? R extends unknown
    ? [Descriptor<L, D> | Descriptor<R, D>] extends [never]
      ? [Legacy] extends [never]
        ? false
        : true
      : true extends SupportsNativeOperator<
            Op,
            Descriptor<L, D>,
            Descriptor<R, D>
          >
        ? true
        : false
    : never
  : never;

type OperatorDialects<Op extends string, L, R, Legacy> = ExpressionDialect<
  L | R
> &
  {
    [D in SqlDialect]: false extends SupportsOperatorOnDialect<
      Op,
      L,
      R,
      D,
      Legacy
    >
      ? never
      : D;
  }[SqlDialect];

type ComparisonDialects<Op extends string, L, R> = OperatorDialects<
  Op,
  L,
  R,
  Matches<R, NonNullable<SqlValue<L>>>
>;

type CastDialects<Native extends SqlTypeDeclaration> = {
  [D in SqlDialect]: [Native] extends [
    Readonly<Record<D, { readonly castTarget: Statement.Fragment }>>,
  ]
    ? D
    : never;
}[SqlDialect];

export interface ProjectedSqlValue<Value> {
  readonly [ProjectedSqlValueTypeId]: Value;
}

type EncodedSqlValue<S extends Schema.Constraint> = unknown extends S["Encoded"]
  ? typeof UnknownSqlValue
  : S["Encoded"];

export type SqlValue<Input> = Input extends Column
  ? Input["schema"]["Encoded"]
  : Input extends Expression<infer S, Column, SqlDialect, infer Value>
    ? Value extends typeof UnknownSqlValue
      ? unknown
      : unknown extends Value
        ? S["Type"]
        : Value
    : Input extends Statement.Fragment
      ? unknown
      : Input;

type Matches<Input, Value> = [NonNullable<SqlValue<Input>>] extends [Value]
  ? unknown
  : never;

type EncodedValue<Input> = Input extends ScalarExpression
  ? Input["schema"]["Encoded"]
  : SqlValue<Input>;

type NullableSchema<S extends Schema.Constraint, Input> =
  null extends EncodedValue<Input> ? Schema.NullOr<S> : S;

export const sqlNullOr = <S extends Schema.Constraint>(schema: S) =>
  Schema.Union([Schema.Null, schema]);

const booleanSchema = Schema.Union([Schema.Boolean, Schema.BooleanFromBit]);

const integerFromBigInt = Schema.BigInt.pipe(
  Schema.decodeTo(
    Schema.Int,
    SchemaTransformation.transform({ decode: Number, encode: BigInt })
  )
);

const countSchema = Schema.Union([
  Schema.Natural,
  Schema.NumberFromString.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0)
  ),
  integerFromBigInt.check(Schema.isGreaterThanOrEqualTo(0)),
]);

const numberSchema = Schema.Union([
  Schema.Finite,
  Schema.FiniteFromString,
  integerFromBigInt,
]);

type SqlFamily = "boolean" | "boolean bit" | "number";

const expressionFamilies = new WeakMap<SchemaAST.AST, SqlFamily>([
  [booleanSchema.ast, "boolean"],
  [Schema.BooleanFromBit.ast, "boolean bit"],
  [countSchema.ast, "number"],
  [numberSchema.ast, "number"],
]);

export const expressionSqlFamily: (
  ast: SchemaAST.AST
) => SqlFamily | undefined = (ast) => {
  const family = expressionFamilies.get(ast);

  if (
    family !== undefined ||
    ast._tag !== "Union" ||
    ast.encoding !== undefined
  ) {
    return family;
  }

  const [value, ...rest] = ast.types.filter((part) => part._tag !== "Null");

  return value !== undefined && rest.length === 0
    ? expressionSqlFamily(value)
    : undefined;
};

const decimalText = /^-?\d+(?:\.(?<fraction>\d+))?$/u;
const nonzeroDigit = /[1-9]/u;

const decimalTransportNumber = (text: string) => {
  const match = decimalText.exec(text);

  if (match === null) {
    return null;
  }

  const number = Number(text);

  if (!Number.isFinite(number)) {
    return null;
  }

  if (Number.isInteger(number)) {
    const fraction = match.groups?.fraction;

    if (
      !Number.isSafeInteger(number) ||
      (fraction !== undefined && nonzeroDigit.test(fraction))
    ) {
      return null;
    }
  }

  return number;
};

export const numericTransportNumber = (value: bigint | string) => {
  if (Predicate.isBigInt(value)) {
    const number = Number(value);

    return Number.isSafeInteger(number) ? number : null;
  }

  return decimalTransportNumber(value);
};

const numberFromDecimalText = Schema.String.check(
  Schema.makeFilter((value) => decimalTransportNumber(value) !== null)
).pipe(
  Schema.decodeTo(
    Schema.Finite,
    SchemaTransformation.transform({ decode: Number, encode: String })
  )
);

export const numericResultSchema = (schema: Schema.Constraint) => {
  const result = Schema.Union([
    schema,
    integerFromBigInt.pipe(Schema.decodeTo(schema)),
    numberFromDecimalText.pipe(Schema.decodeTo(schema)),
  ]);

  expressionFamilies.set(result.ast, "number");

  return result;
};

const columnResultSchemas = new WeakMap<Column, Schema.Constraint>();

export const setColumnResultSchema = (
  column: Column,
  schema: Schema.Constraint
) => columnResultSchemas.set(column, schema);

const assertedColumns = new WeakMap<Column, Column>();

export const originalColumn = (column: Column) =>
  assertedColumns.get(column) ?? column;

const NotNullTypeId = Symbol("effect-query-builder/NotNull");

export interface NotNull {
  readonly [NotNullTypeId]: true;
}

/** Require a non-null result for this selected column without changing the SQL. */
export const $notNull: <C extends Column>(column: C) => C & NotNull = (
  column
) => {
  const asserted = Object.freeze({ ...column, [NotNullTypeId]: true as const });
  assertedColumns.set(asserted, originalColumn(column));
  const resultSchema = columnResultSchemas.get(column);

  if (resultSchema !== undefined) {
    setColumnResultSchema(asserted, resultSchema);
  }

  return asserted;
};

export const assertsNotNull = (
  item: Column | Expression
): item is Column & NotNull => Predicate.hasProperty(item, NotNullTypeId);

export const isExpression = <Input>(
  value: Input
): value is Input & Expression =>
  Predicate.hasProperty(value, ExpressionTypeId) &&
  value[ExpressionTypeId] === true;

export const isOrdering = <Input>(value: Input): value is Input & Ordering =>
  Predicate.hasProperty(value, OrderingTypeId) &&
  value[OrderingTypeId] === true;

export const makeExpression = <
  S extends Schema.Constraint,
  Refs extends Column,
  Dialect extends SqlDialect = SqlDialect,
  Value = S["Type"],
  Native = unknown,
>(
  schema: S,
  node: Node,
  references: readonly Refs[]
) =>
  Object.freeze<Expression<S, Refs, Dialect, Value, Native>>({
    [ExpressionTypeId]: true,
    node,
    references: Object.freeze(references),
    schema,
  });

export const toExpressionNode: (value: ExpressionInput | Expression) => Node = (
  value
) => {
  if (isExpression(value)) {
    return value.node;
  }

  if (Statement.isFragment(value)) {
    return {
      kind: "raw",
      value: Statement.fragment([
        Statement.literal("("),
        ...value.segments,
        Statement.literal(")"),
      ]),
    };
  }

  const native = nativeColumnType(value);

  return native === undefined
    ? { kind: "column", name: value.name, table: value.table.name }
    : { kind: "column", name: value.name, table: value.table.name, native };
};

const expressionInput = (
  value: Operand | Statement.Fragment
): value is ExpressionInput =>
  isColumn(value) || isExpression(value) || Statement.isFragment(value);

const toOperandNode: (value: Operand | Statement.Fragment) => Node = (value) =>
  expressionInput(value)
    ? toExpressionNode(value)
    : { kind: "parameter", value };

export const encodedNativeParameter: (
  column: Column,
  value: Statement.Parameter["value"]
) => Node = (column, value) => {
  const native = nativeColumnType(column);

  return native === undefined
    ? { kind: "parameter", value }
    : { kind: "nativeParameter", value, native };
};

function referencesOf<Operands extends readonly unknown[]>(
  operands: Operands
): readonly InputReferences<Operands[number]>[];
function referencesOf(operands: readonly unknown[]) {
  return operands.flatMap((value) => {
    if (isColumn(value)) {
      return [value];
    }

    return isExpression(value) ? value.references : [];
  });
}

const composeExpression: <
  S extends Schema.Constraint,
  Operands extends readonly (Operand | Statement.Fragment)[],
  Value = S["Type"],
  D extends SqlDialect = SqlDialect,
>(
  schema: S,
  node: Node,
  operands: Operands
) => Expression<
  S,
  InputReferences<Operands[number]>,
  D & ExpressionDialect<Operands[number]>,
  Value
> &
  DialectSensitive<NeedsDialectSensitivity<Operands[number]>> = (
  schema,
  node,
  operands
) => makeExpression(schema, node, referencesOf(operands));

const mayBeNull = (operand: Operand | Statement.Fragment) => {
  if (isColumn(operand)) {
    return operand.nullable;
  }

  return isExpression(operand)
    ? inferColumnStorage(operand.schema.ast).nullable
    : Statement.isFragment(operand);
};

function nullPropagating<
  S extends Schema.Constraint,
  Operands extends readonly (Operand | Statement.Fragment)[],
  D extends SqlDialect = SqlDialect,
>(
  schema: S,
  node: Node,
  operands: Operands
): Expression<
  NullableSchema<S, Operands[number]>,
  InputReferences<Operands[number]>,
  D & ExpressionDialect<Operands[number]>
> &
  DialectSensitive<NeedsDialectSensitivity<Operands[number]>>;
function nullPropagating(
  schema: Schema.Constraint,
  node: Node,
  operands: readonly (Operand | Statement.Fragment)[]
) {
  return composeExpression(
    operands.some(mayBeNull) ? Schema.NullOr(schema) : schema,
    node,
    operands
  );
}

const binary = (operator: Operator, left: Operand, right: Operand) =>
  ({
    kind: "binary",
    left: toOperandNode(left),
    operator,
    right: toOperandNode(right),
  }) satisfies Node;

const comparison =
  <Op extends Operator>(operator: Op) =>
  <L extends ScalarExpression, R extends Operand>(
    left: L,
    right: R & CheckDialect<ComparisonDialects<Op, NoInfer<L>, NoInfer<R>>>
  ) =>
    nullPropagating<
      typeof booleanSchema,
      readonly [L, R],
      ComparisonDialects<Op, L, R>
    >(booleanSchema, binary(operator, left, right), [left, right]);

export const eq = comparison("=");
export const neq = comparison("<>");
export const gt = comparison(">");
export const gte = comparison(">=");
export const lt = comparison("<");
export const lte = comparison("<=");

type CastInput = Operand | Statement.Fragment;

/** Cast a value to a dialect-specific SQL type and decode it with the supplied Schema. */
export function cast<
  const Input extends CastInput,
  const Native extends SqlTypeDeclaration,
  S extends Schema.Constraint,
>(
  input: Input &
    CheckDialect<
      ExpressionDialect<NoInfer<Input>> & CastDialects<NoInfer<Native>>
    >,
  declaration: Native,
  schema: S
): Expression<
  NullableSchema<S, Input>,
  InputReferences<Input>,
  ExpressionDialect<Input> & CastDialects<Native>,
  EncodedSqlValue<S>,
  Native
> &
  DialectSensitive<true>;
export function cast(
  input: CastInput,
  type: SqlTypeDeclaration,
  schema: Schema.Constraint
) {
  const declaration = defineSqlType(type);

  const native = nativeResultType(
    declaration,
    sqlDialects.filter(
      (dialect) => declaration[dialect]?.castTarget !== undefined
    )
  );

  return makeExpression(
    mayBeNull(input) ? sqlNullOr(schema) : schema,
    { kind: "cast", operand: toOperandNode(input), native },
    referencesOf([input])
  );
}

type SqlOperatorDialect<Op extends string> =
  Op extends `${string}${"#" | "?" | "`"}${string}` ? "pg" : SqlDialect;

type NativeOperatorDialects<Op extends string, L, R> = OperatorDialects<
  Op,
  L,
  R,
  never
> &
  SqlOperatorDialect<Op>;

/** Apply a declared native infix operator with an optional native result type. */
export function sqlOperator<
  const Op extends string,
  const L extends ScalarExpression,
  const R extends ScalarExpression,
  S extends Schema.Constraint,
  const Native extends SqlTypeDeclaration,
>(
  operator: Op,
  left: L,
  right: R &
    CheckDialect<
      NativeOperatorDialects<NoInfer<Op>, NoInfer<L>, NoInfer<R>> &
        DeclaredSqlTypeDialects<NoInfer<Native>>
    >,
  schema: S,
  result: Native
): Expression<
  NullableSchema<S, L | R>,
  InputReferences<L | R>,
  NativeOperatorDialects<Op, L, R> & DeclaredSqlTypeDialects<Native>,
  EncodedSqlValue<S>,
  Native
> &
  DialectSensitive<NeedsDialectSensitivity<L | R>>;
export function sqlOperator<
  const Op extends string,
  const L extends ScalarExpression,
  const R extends ScalarExpression,
  S extends Schema.Constraint,
>(
  operator: Op,
  left: L,
  right: R &
    CheckDialect<NativeOperatorDialects<NoInfer<Op>, NoInfer<L>, NoInfer<R>>>,
  schema: S
): Expression<
  NullableSchema<S, L | R>,
  InputReferences<L | R>,
  NativeOperatorDialects<Op, L, R>,
  EncodedSqlValue<S>
> &
  DialectSensitive<NeedsDialectSensitivity<L | R>>;
export function sqlOperator(
  operator: string,
  left: ScalarExpression,
  right: ScalarExpression,
  schema: Schema.Constraint,
  result?: SqlTypeDeclaration
) {
  return nullPropagating(
    schema,
    {
      kind: "sqlOperator",
      left: toExpressionNode(left),
      operator,
      right: toExpressionNode(right),
      native:
        result === undefined
          ? undefined
          : nativeResultType(defineSqlType(result)),
    },
    [left, right]
  );
}

type NativeColumn = Column & { readonly nativeType: SqlTypeDeclaration };

type BindDialects<C extends NativeColumn> = {
  [D in DeclaredSqlTypeDialects<C["nativeType"]>]: IncompatibleBinding<
    C["nativeType"][D],
    C["schema"]["Encoded"]
  > extends never
    ? D
    : never;
}[DeclaredSqlTypeDialects<C["nativeType"]>];

/** Encode a native column's application value and prepare a typed SQL parameter. */
export function bind<
  C extends NativeColumn,
  const D extends BindDialects<C> = BindDialects<C>,
>(
  column: C,
  input: C["schema"]["Type"],
  dialect: D
): Effect.Effect<
  Expression<
    C["schema"],
    never,
    D,
    EncodedSqlValue<C["schema"]>,
    Pick<C["nativeType"], D>
  >,
  Schema.SchemaError,
  C["schema"]["EncodingServices"]
>;
export function bind(
  column: NativeColumn,
  input: Schema.Constraint["Type"],
  dialect: SqlDialect
) {
  const descriptor = column.nativeType[dialect];

  if (descriptor === undefined) {
    throw new TypeError(
      `No native SQL type for ${column.table.name}.${column.key} on ${dialect}`
    );
  }

  const declaration = { [dialect]: descriptor };
  const native: SqlTypeUsage = nativeResultType(declaration);
  const encode = Schema.encodeEffect(column.schema);

  return Effect.map(encode(input), (encoded) => {
    const operand = {
      kind: "parameter",
      value: bindSqlType(encoded, descriptor),
    } as const;

    return makeExpression(
      column.schema,
      descriptor.castTarget === undefined
        ? { ...operand, native }
        : { kind: "cast", operand, native },
      []
    );
  });
}

const logical =
  (operator: "AND" | "OR") =>
  <const Terms extends readonly PredicateInput[]>(
    ...terms: Terms & CheckDialect<ExpressionDialect<NoInfer<Terms>[number]>>
  ) => {
    const [first, ...rest] = terms;

    let node: Node =
      first === undefined
        ? { kind: "booleanLiteral", value: emptyLogicalIdentity(operator) }
        : toExpressionNode(first);

    for (const term of rest) {
      node = {
        kind: "binary",
        left: node,
        operator,
        right: toExpressionNode(term),
      };
    }

    return nullPropagating(booleanSchema, node, terms);
  };

export const and = logical("AND");
export const or = logical("OR");

export const not = <Input extends PredicateInput>(operand: Input) =>
  nullPropagating(
    booleanSchema,
    { kind: "not", operand: toExpressionNode(operand) },
    [operand]
  );

const nullCheck =
  (negate: boolean) =>
  <Input extends ExpressionInput>(operand: Input) =>
    composeExpression(
      booleanSchema,
      { kind: "nullCheck", negate, operand: toExpressionNode(operand) },
      [operand]
    );

export const isNull = nullCheck(false);
export const isNotNull = nullCheck(true);

const matchPattern =
  <Op extends "LIKE" | "ILIKE">(operator: Op) =>
  <L extends ScalarExpression, R extends Operand>(
    left: L & Matches<L, string>,
    pattern: R & CheckDialect<PatternDialects<Op, NoInfer<L>, NoInfer<R>>>
  ) =>
    nullPropagating<
      typeof booleanSchema,
      readonly [L, R],
      PatternDialects<Op, L, R>
    >(booleanSchema, binary(operator, left, pattern), [left, pattern]);

type PatternDialects<Op extends "LIKE" | "ILIKE", L, R> = (Op extends "ILIKE"
  ? "pg"
  : SqlDialect) &
  OperatorDialects<Op, L, R, Matches<L, string> & Matches<R, string>>;

export const like = matchPattern("LIKE");
export const ilike = matchPattern("ILIKE");

export const jsonbGet = <
  Input extends ScalarExpression,
  S extends Schema.Constraint,
>(
  input: Input & CheckDialect<"pg" & ExpressionDialect<NoInfer<Input>>>,
  key: string,
  schema: S
) => {
  const nullable = sqlNullOr(schema);

  return composeExpression<
    typeof nullable,
    readonly [Input],
    Schema.Json,
    "pg"
  >(nullable, binary("->", input, key), [input]);
};

export const jsonbText = <Input extends ScalarExpression>(
  input: Input & CheckDialect<"pg" & ExpressionDialect<NoInfer<Input>>>,
  key: string
) => {
  const schema = sqlNullOr(Schema.String);

  return composeExpression<
    typeof schema,
    readonly [Input],
    string | null,
    "pg"
  >(schema, binary("->>", input, key), [input]);
};

export const jsonbContains = <Input extends ScalarExpression>(
  input: Input & CheckDialect<"pg" & ExpressionDialect<NoInfer<Input>>>,
  value: Schema.Json
) =>
  nullPropagating<typeof booleanSchema, readonly [Input], "pg">(
    booleanSchema,
    binary("@>", input, JSON.stringify(value)),
    [input]
  );

export const jsonbHasKey = <Input extends ScalarExpression>(
  input: Input & CheckDialect<"pg" & ExpressionDialect<NoInfer<Input>>>,
  key: string
) =>
  nullPropagating<typeof booleanSchema, readonly [Input], "pg">(
    booleanSchema,
    binary("?", input, key),
    [input]
  );

const sqliteJson = <
  Input extends ScalarExpression,
  S extends Schema.Constraint,
>(
  name: Extract<Node, { kind: "sqliteJson" }>["name"],
  input: Input,
  path: string,
  schema: S
) => {
  const nullable = sqlNullOr(schema);

  return composeExpression<
    typeof nullable,
    readonly [Input],
    EncodedSqlValue<typeof nullable>,
    "sqlite"
  >(
    nullable,
    {
      kind: "sqliteJson",
      name,
      operand: toExpressionNode(input),
      path: toOperandNode(path),
    },
    [input]
  );
};

export const jsonExtract = <
  Input extends ScalarExpression,
  S extends Schema.Constraint,
>(
  input: Input & CheckDialect<"sqlite" & ExpressionDialect<NoInfer<Input>>>,
  path: string,
  schema: S
) => sqliteJson("json_extract", input, path, schema);

export const jsonType = <Input extends ScalarExpression>(
  input: Input & CheckDialect<"sqlite" & ExpressionDialect<NoInfer<Input>>>,
  path = "$"
) => sqliteJson("json_type", input, path, Schema.String);

export const jsonArrayLength = <Input extends ScalarExpression>(
  input: Input & CheckDialect<"sqlite" & ExpressionDialect<NoInfer<Input>>>,
  path = "$"
) => sqliteJson("json_array_length", input, path, Schema.Int);

export const between = <
  Input extends ScalarExpression,
  Lower extends Operand,
  Upper extends Operand,
>(
  operand: Input,
  lower: Lower &
    CheckDialect<ComparisonDialects<">=", NoInfer<Input>, NoInfer<Lower>>>,
  upper: Upper &
    CheckDialect<
      BetweenDialects<NoInfer<Input>, NoInfer<Lower>, NoInfer<Upper>>
    >
) =>
  nullPropagating<
    typeof booleanSchema,
    readonly [Input, Lower, Upper],
    BetweenDialects<Input, Lower, Upper>
  >(
    booleanSchema,
    {
      kind: "between",
      lower: toOperandNode(lower),
      operand: toExpressionNode(operand),
      upper: toOperandNode(upper),
    },
    [operand, lower, upper]
  );

type BetweenDialects<Input, Lower, Upper> = ComparisonDialects<
  ">=",
  Input,
  Lower
> &
  ComparisonDialects<"<=", Input, Upper>;

type Membership<Input, Item> = Expression<
  NullableSchema<typeof booleanSchema, Input | Item>,
  InputReferences<Input | Item>,
  ComparisonDialects<"=", Input, Item>
> &
  DialectSensitive<NeedsDialectSensitivity<Input | Item>>;

const inList = (negate: boolean) => {
  function membership<
    Input extends ScalarExpression,
    const Items extends readonly Operand[],
  >(
    operand: Input,
    values: Items &
      CheckDialect<
        ComparisonDialects<"=", NoInfer<Input>, NoInfer<Items>[number]>
      >
  ): Membership<Input, Items[number]>;
  function membership<Input extends ScalarExpression, Item extends Operand>(
    operand: Input,
    values: readonly Item[] &
      CheckDialect<ComparisonDialects<"=", NoInfer<Input>, NoInfer<Item>>>
  ): Membership<Input, Item>;
  function membership(operand: ScalarExpression, values: readonly Operand[]) {
    return nullPropagating(
      booleanSchema,
      {
        kind: "in",
        negate,
        operand: toExpressionNode(operand),
        values: values.map(toOperandNode),
      },
      [operand, ...values]
    );
  }

  return membership;
};

export const inArray = inList(false);
export const notInArray = inList(true);

type Numeric = number | bigint;

type Orderable = string | Numeric | Date;

type ArithmeticAnchor<L, R> = [L] extends [ScalarExpression]
  ? unknown
  : [R] extends [ScalarExpression]
    ? unknown
    : never;

const numericBinary = (
  operator: "+" | "-" | "*" | "/",
  left: Operand,
  right: Operand
) => {
  if (
    !isColumn(left) &&
    !isExpression(left) &&
    !isColumn(right) &&
    !isExpression(right)
  ) {
    throw new TypeError(
      "SQL arithmetic requires a numeric column or expression"
    );
  }

  return binary(operator, left, right);
};

const arithmetic =
  <Op extends "+" | "-" | "*">(operator: Op) =>
  <L extends Operand, R extends Operand>(
    left: L & Matches<L, Numeric>,
    right: R &
      Matches<R, Numeric> &
      ArithmeticAnchor<NoInfer<L>, NoInfer<R>> &
      CheckDialect<OperatorDialects<Op, NoInfer<L>, NoInfer<R>, unknown>>
  ) =>
    nullPropagating<
      typeof numberSchema,
      readonly [L, R],
      OperatorDialects<Op, L, R, unknown>
    >(numberSchema, numericBinary(operator, left, right), [left, right]);

export const add = arithmetic("+");
export const subtract = arithmetic("-");
export const multiply = arithmetic("*");

export const divide = <L extends Operand, R extends Operand>(
  left: L & Matches<L, Numeric>,
  right: R &
    Matches<R, Numeric> &
    ArithmeticAnchor<NoInfer<L>, NoInfer<R>> &
    CheckDialect<OperatorDialects<"/", NoInfer<L>, NoInfer<R>, unknown>>
) =>
  composeExpression<
    Schema.NullOr<typeof numberSchema>,
    readonly [L, R],
    number | null,
    OperatorDialects<"/", L, R, unknown>
  >(Schema.NullOr(numberSchema), numericBinary("/", left, right), [
    left,
    right,
  ]);

interface AggregateOptions {
  readonly distinct?: boolean;
}

export function count(): Expression<
  typeof countSchema,
  never,
  SqlDialect,
  number
>;
export function count<Input extends ExpressionInput>(
  operand: Input,
  options?: AggregateOptions
): Expression<
  typeof countSchema,
  InputReferences<Input>,
  ExpressionDialect<Input>,
  number
> &
  DialectSensitive<NeedsDialectSensitivity<Input>>;
export function count(operand?: ExpressionInput, options?: AggregateOptions) {
  return operand === undefined
    ? makeExpression(countSchema, { kind: "aggregate", name: "COUNT" }, [])
    : composeExpression(
        countSchema,
        {
          distinct: options?.distinct,
          kind: "aggregate",
          name: "COUNT",
          operand: toExpressionNode(operand),
        },
        [operand]
      );
}

const numericAggregate =
  (name: "SUM" | "AVG") =>
  <Input extends ScalarExpression>(
    operand: Input & Matches<Input, Numeric>,
    options?: AggregateOptions
  ) =>
    composeExpression(
      Schema.NullOr(numberSchema),
      {
        distinct: options?.distinct,
        kind: "aggregate",
        name,
        operand: toExpressionNode(operand),
      },
      [operand]
    );

export const sum = numericAggregate("SUM");
export const avg = numericAggregate("AVG");

const extremum = (name: "MIN" | "MAX") => {
  function aggregate<Input extends ScalarExpression>(
    operand: Input & Matches<Input, Orderable>
  ): Expression<
    ReturnType<typeof sqlNullOr<Input["schema"]>>,
    InputReferences<Input>,
    ExpressionDialect<Input>,
    SqlValue<Input> | null,
    ExpressionNativeType<Input>
  > &
    DialectSensitive<NeedsDialectSensitivity<Input>>;
  function aggregate(operand: ScalarExpression) {
    const resultSchema = isColumn(operand)
      ? columnResultSchemas.get(operand)
      : undefined;

    const node = toExpressionNode(operand);

    return composeExpression(
      sqlNullOr(resultSchema ?? operand.schema),
      { kind: "aggregate", name, operand: node, native: node.native },
      [operand]
    );
  }

  return aggregate;
};

export const min = extremum("MIN");
export const max = extremum("MAX");

export const raw = <S extends Schema.Constraint>(
  schema: S,
  fragment: Statement.Fragment
) =>
  makeExpression<S, never, SqlDialect, EncodedSqlValue<S>>(
    schema,
    toExpressionNode(fragment),
    []
  );

const ordering =
  (direction: Ordering["direction"]) =>
  <Input extends ExpressionInput>(expression: Input) =>
    Object.freeze<Ordering<Input>>({
      [OrderingTypeId]: true,
      direction,
      expression,
    });

export const asc = ordering("asc");
export const desc = ordering("desc");
