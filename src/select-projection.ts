import {
  Array as Arr,
  Effect,
  Equal,
  Predicate,
  Schema,
  SchemaAST,
  SchemaGetter,
  SchemaIssue,
} from "effect";
import type { Types } from "effect";
import { forEach, map } from "effect/Effect";
import type { SqlConnection, Statement } from "effect/sql";

import { inferColumnStorage } from "./column-storage.ts";
import {
  assertsNotNull,
  expressionSqlFamily,
  isExpression,
  numericResultSchema,
  numericTransportNumber,
  toExpressionNode,
} from "./expression.ts";
import type { Expression, NotNull } from "./expression.ts";
import type {
  Expression as Node,
  JsonProjectionTransport,
  Projection,
  SelectStatement,
} from "./kernel/ast.ts";
import { projectionAlias } from "./kernel/invariants.ts";
import {
  areSetEncodingsCompatible,
  sameProjectionLayout,
} from "./select-invariants.ts";
import {
  derivedDefinition,
  isDerivedSource,
  isSource,
} from "./select-source.ts";
import type { Source } from "./select-source.ts";
import type { SqlTypeUsage } from "./sql-type.ts";
import { isColumn } from "./table.ts";
import type { Column } from "./table.ts";

type SqlExpression = Node<Statement.Fragment>;

export type SelectionItem = Source | Column | Expression;

export type Selection = Source | Readonly<Record<string, SelectionItem>>;

export type IsOuter<V, Nulls extends string> = V extends Source
  ? V["name"] extends Nulls
    ? true
    : false
  : V extends Column
    ? V["table"]["name"] extends Nulls
      ? true
      : false
    : V extends { readonly node: { readonly kind: "jsonSubquery" } }
      ? false
      : V extends Expression
        ? Extract<V["references"][number]["table"]["name"], Nulls> extends never
          ? false
          : true
        : false;

type Value<V extends SelectionItem, Nulls extends string> = V extends Column &
  NotNull
  ? Exclude<V["schema"]["Type"], null>
  : | (V extends Source
        ? Effect.Success<ReturnType<V["decodeRow"]>>
        : V extends Column | Expression
          ? V["schema"]["Type"]
          : never)
    | (IsOuter<V, Nulls> extends true ? null : never);

export type Selected<
  P extends Selection,
  Nulls extends string,
> = P extends Source
  ? Value<P, Nulls>
  : {
      readonly [K in keyof P]: P[K] extends SelectionItem
        ? Value<P[K], Nulls>
        : never;
    };

type ItemServices<V> = V extends Source
  ? Effect.Services<ReturnType<V["decodeRow"]>>
  : V extends Column | Expression
    ? V["schema"]["DecodingServices"]
    : never;

export type DecodeServices<P extends Selection> = P extends Source
  ? ItemServices<P>
  : ItemServices<P[keyof P]>;

type Decode = (
  row: SqlConnection.Row
) => Effect.Effect<unknown, Schema.SchemaError, unknown>;

export interface ProjectionField {
  readonly alias: string;
  readonly schema: Schema.Constraint;
  readonly resultSchema?: Schema.Constraint;
  readonly native?: SqlTypeUsage;
  readonly inputs: readonly string[];
  readonly nullable: boolean;
  /** Number of presence markers already in scope when $notNull was applied. Later joins may still yield a missing row. */
  readonly assertionMarkerCount?: number;
  readonly decode: Decode;
}

const decodeNonNull = Schema.decodeUnknownEffect(
  Schema.Unknown.check(
    Schema.makeFilter((value) => value !== null || "Expected a non-null column")
  )
);

const requireValue: (field: ProjectionField) => ProjectionField = (field) => ({
  ...field,
  assertionMarkerCount: field.inputs.length - 1,
  decode: (row) =>
    row[field.alias] === null
      ? decodeNonNull(null)
      : Effect.flatMap(field.decode(row), decodeNonNull),
});

export interface ProjectionPlan {
  readonly columns: Arr.NonEmptyReadonlyArray<
    Projection<Statement.Fragment> & {
      readonly alias: string;
      readonly slot: ProjectionSlot;
    }
  >;
  readonly decode: Decode;
  readonly fields: Readonly<Record<string, ProjectionField>>;
  readonly presence: ReadonlyMap<string, string>;
}

const markerExpression: (
  operand: SqlExpression,
  grouped: boolean
) => SqlExpression = (operand, grouped) =>
  grouped
    ? {
        kind: "binary",
        operator: ">",
        left: { kind: "aggregate", name: "COUNT", operand },
        right: { kind: "numberLiteral", value: 0 },
      }
    : { kind: "nullCheck", negate: true, operand };

const inheritedMarker = (operand: SqlExpression, grouped: boolean) =>
  markerExpression(
    {
      kind: "caseWhen",
      condition: operand,
      result: { kind: "numberLiteral", value: 1 },
    },
    grouped
  );

const nonNullScalar = new Set<SchemaAST.AST["_tag"]>([
  "BigInt",
  "Boolean",
  "Enum",
  "Literal",
  "Number",
  "String",
  "TemplateLiteral",
]);

const preservesNull = (ast: SchemaAST.AST) => {
  if (ast.encoding !== undefined || ast.checks !== undefined) {
    return false;
  }

  return (
    ast._tag === "Null" ||
    (ast._tag === "Union" &&
      ast.types.some((part) => part._tag === "Null") &&
      ast.types.every(
        (part) =>
          part.encoding === undefined &&
          (part._tag === "Null"
            ? part.checks === undefined
            : nonNullScalar.has(part._tag))
      ))
  );
};

const missing = (row: SqlConnection.Row, marker: string | undefined) => {
  if (marker === undefined) {
    return false;
  }

  const value = row[marker];

  return (
    value === null ||
    value === false ||
    value === 0 ||
    value === 0n ||
    value === "0"
  );
};

const projectObject =
  (fields: readonly (readonly [string, Decode])[]) =>
  (row: SqlConnection.Row) =>
    map(
      forEach(fields, ([key, decode]) =>
        map(decode(row), (value) => [key, value] as const)
      ),
      Object.fromEntries
    );

type FieldPath = readonly string[];

interface ProjectionSlot {
  readonly role:
    | "empty projection"
    | "inherited presence"
    | "presence"
    | "value";
  readonly path: FieldPath;
  readonly markers?: readonly string[];
  readonly assertionMarkerCount?: number;
  readonly encoding?: string;
  readonly booleanCodec?: "predicate" | "bit";
  readonly numericTransport?: true;
  readonly jsonTransport?: JsonProjectionTransport;
  readonly nestedAssertions?: readonly NestedAssertion[];
}

const literalFamily = (value: SchemaAST.LiteralValue) => {
  if (Predicate.isString(value)) {
    return "string";
  }

  if (Predicate.isNumber(value)) {
    return "number";
  }

  return Predicate.isBoolean(value) ? "boolean" : "bigint";
};

const encodedFamily: (ast: SchemaAST.AST) => string | undefined = (ast) => {
  if (ast._tag === "Union") {
    const branches = ast.types
      .filter((part) => part._tag !== "Null" && part._tag !== "Undefined")
      .map(encodedFamily);

    const known = branches.filter(Predicate.isString);

    return known.length === branches.length
      ? [...new Set(known)].toSorted().join("|")
      : undefined;
  }

  if (ast._tag === "Literal") {
    return literalFamily(ast.literal);
  }

  if (ast._tag === "Enum") {
    return [...new Set(ast.enums.map(([, value]) => literalFamily(value)))]
      .toSorted()
      .join("|");
  }

  if (ast._tag === "TemplateLiteral") {
    return "string";
  }

  return nonNullScalar.has(ast._tag) || ast._tag === "Null"
    ? ast._tag.toLowerCase()
    : undefined;
};

interface NestedAssertion {
  readonly alias: string;
  readonly path: FieldPath;
  readonly laterJoins?: number;
  readonly children?: readonly NestedAssertion[];
}

const jsonProjectionSchemas = new WeakMap<
  SchemaAST.AST,
  readonly NestedAssertion[]
>();

const jsonRow = Schema.Record(Schema.String, Schema.Unknown);
const jsonRows = Schema.Array(jsonRow);
const nullableJsonRow = Schema.NullOr(jsonRow);

const jsonPayloads = {
  many: Schema.Union([jsonRows, Schema.fromJsonString(jsonRows)]),
  one: Schema.Union([nullableJsonRow, Schema.fromJsonString(nullableJsonRow)]),
};

type JsonPayload = typeof jsonRow.Type | typeof jsonRows.Type | null;

const isJsonRowArray = (value: JsonPayload): value is typeof jsonRows.Type =>
  Arr.isArray(value);

const wallClock = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u;
const integerText = /^-?\d+$/u;

const fromSqlDate = (value: string) => {
  const iso = value.replace(" ", "T");

  return new Date(wallClock.test(iso) ? `${iso}Z` : iso);
};

const laterJoinCount = (slot: ProjectionSlot) =>
  slot.assertionMarkerCount === undefined
    ? undefined
    : (slot.markers?.length ?? 0) - slot.assertionMarkerCount;

export const nestedRowSchema = (
  plan: ProjectionPlan,
  cardinality: "many" | "one"
) => {
  const encodedStrings = plan.columns.filter(
    ({ slot }) =>
      slot.jsonTransport === "date" || slot.jsonTransport === "bigint"
  );

  const decode = (row: SqlConnection.Row) => {
    let normalized: Types.Mutable<SqlConnection.Row> | undefined;

    for (const { alias, slot } of encodedStrings) {
      const input = row[alias];

      if (!Predicate.isString(input)) {
        continue;
      }

      if (slot.jsonTransport === "date") {
        normalized ??= { ...row };
        normalized[alias] = fromSqlDate(input);
      } else if (integerText.test(input)) {
        normalized ??= { ...row };
        normalized[alias] = BigInt(input);
      }
    }

    return plan.decode(normalized ?? row);
  };

  const schema = jsonPayloads[cardinality].pipe(
    Schema.decodeTo(Schema.Unknown, {
      decode: SchemaGetter.transformEffect((value) => {
        if (isJsonRowArray(value)) {
          return forEach(value, (row, index) =>
            Effect.mapError(
              decode(row),
              ({ issue }) => new SchemaIssue.Pointer([index], issue)
            )
          );
        }

        return value === null
          ? Effect.succeed(null)
          : Effect.mapError(decode(value), ({ issue }) => issue);
      }),
      encode: SchemaGetter.forbidden(
        () => "A nested SELECT projection only supports decoding"
      ),
    })
  );

  const assertions = plan.columns.flatMap(({ alias, slot }) => {
    const laterJoins = laterJoinCount(slot);
    const children = slot.nestedAssertions;

    return laterJoins === undefined && children === undefined
      ? []
      : [{ alias, path: slot.path, laterJoins, children }];
  });

  jsonProjectionSchemas.set(schema.ast, assertions);

  return schema;
};

const representationId = (ast: SchemaAST.AST) => {
  const representation = SchemaAST.resolve(ast)?.representation;

  return Predicate.hasProperty(representation, "id")
    ? representation.id
    : undefined;
};

const dateRepresentation = representationId(Schema.Date.ast);

const isEncodedDate = (ast: SchemaAST.AST) => {
  const parts =
    ast._tag === "Union"
      ? ast.types.filter(
          (part) => part._tag !== "Null" && part._tag !== "Undefined"
        )
      : [ast];

  return (
    dateRepresentation !== undefined &&
    parts.length > 0 &&
    parts.every(
      (part) =>
        part._tag === "Declaration" &&
        representationId(part) === dateRepresentation
    )
  );
};

const projectionEncoding: (
  schema: Schema.Constraint
) => Pick<
  ProjectionSlot,
  | "encoding"
  | "booleanCodec"
  | "numericTransport"
  | "jsonTransport"
  | "nestedAssertions"
> = (schema) => {
  const assertions = jsonProjectionSchemas.get(schema.ast);

  if (assertions !== undefined) {
    return {
      jsonTransport: "json",
      nestedAssertions: assertions.length === 0 ? undefined : assertions,
    };
  }

  const family = expressionSqlFamily(schema.ast);

  if (family === "number") {
    return { numericTransport: true, encoding: family };
  }

  const encoded = SchemaAST.toEncoded(schema.ast);

  if (isEncodedDate(encoded)) {
    return { jsonTransport: "date" };
  }

  const encoding = encodedFamily(encoded);

  if (family === "boolean") {
    return { encoding, booleanCodec: "predicate" };
  }

  if (family === "boolean bit") {
    return { encoding, booleanCodec: "bit" };
  }

  return {
    encoding,
    jsonTransport: encoding === "bigint" ? "bigint" : undefined,
  };
};

const requiresMarkers = (
  marker: string | undefined,
  inherited: readonly string[] = []
) => (marker === undefined ? inherited : [...inherited, marker]);

type ProjectionColumn = ProjectionPlan["columns"][number];

const normalizeNumbers = (
  row: SqlConnection.Row,
  aliases: Iterable<string>
) => {
  let mapped: Types.Mutable<SqlConnection.Row> | undefined;

  for (const alias of aliases) {
    const value = row[alias];

    if (!Predicate.isBigInt(value) && !Predicate.isString(value)) {
      continue;
    }

    const number = numericTransportNumber(value);

    if (number !== null) {
      mapped ??= { ...row };
      mapped[alias] = number;
    }
  }

  return mapped ?? row;
};

const withNumericSetTransport: (
  plan: ProjectionPlan,
  operands: readonly ProjectionPlan[]
) => ProjectionPlan = (plan, operands) => {
  const promotedPaths = new Set(
    operands.flatMap(({ columns }) =>
      columns
        .filter(({ slot }) => slot.numericTransport)
        .map(({ slot }) => JSON.stringify(slot.path))
    )
  );

  const promotedAliases = new Set(
    plan.columns.flatMap(({ alias, slot }) =>
      slot.encoding === "number" &&
      !slot.numericTransport &&
      promotedPaths.has(JSON.stringify(slot.path))
        ? [alias]
        : []
    )
  );

  if (promotedAliases.size === 0) {
    return plan;
  }

  const [first, ...rest] = plan.columns;

  const promoteColumn = (column: ProjectionColumn) =>
    promotedAliases.has(column.alias)
      ? { ...column, slot: { ...column.slot, numericTransport: true } as const }
      : column;

  return {
    ...plan,
    columns: [promoteColumn(first), ...rest.map(promoteColumn)],
    decode: (row) => plan.decode(normalizeNumbers(row, promotedAliases)),
    fields: Object.fromEntries(
      Object.entries(plan.fields).map(([key, field]) => [
        key,
        promotedAliases.has(field.alias)
          ? {
              ...field,
              decode: (row: SqlConnection.Row) =>
                field.decode(normalizeNumbers(row, [field.alias])),
              resultSchema: numericResultSchema(field.schema),
            }
          : field,
      ])
    ),
  };
};

export const isNullableProjectionField = (field: ProjectionField) =>
  field.nullable || inferColumnStorage(field.schema.ast).nullable;

export const withSetProjection = (
  plan: ProjectionPlan,
  sets: readonly {
    readonly operand: { readonly plan: ProjectionPlan };
    readonly operator: NonNullable<
      SelectStatement<Statement.Fragment>["sets"]
    >[number]["operator"];
  }[]
) => {
  const result = withNumericSetTransport(
    plan,
    sets.map(({ operand }) => operand.plan)
  );

  const nullableKeys = new Set<string>();

  for (const { operand, operator } of sets) {
    if (operator === "UNION" || operator === "UNION ALL") {
      for (const [key, field] of Object.entries(operand.plan.fields)) {
        if (isNullableProjectionField(field)) {
          nullableKeys.add(key);
        }
      }
    }
  }

  if (nullableKeys.size === 0) {
    return result;
  }

  return {
    ...result,
    fields: Object.fromEntries(
      Object.entries(result.fields).map(([key, field]) => [
        key,
        nullableKeys.has(key) ? { ...field, nullable: true } : field,
      ])
    ),
  };
};

const projectionLayout = (columns: readonly ProjectionColumn[]) => {
  const positions = new Map(columns.map(({ alias }, index) => [alias, index]));

  return columns.map(({ slot: { role, path, markers } }) => ({
    role,
    path,
    markers:
      markers
        ?.map((marker) => positions.get(marker))
        .filter(Predicate.isNumber)
        .map(String) ?? [],
  }));
};

const assertCompatibleEncoding = (
  left: readonly ProjectionColumn[],
  right: readonly ProjectionColumn[]
) => {
  if (
    left.some(({ slot }, index) => {
      const other = right[index]?.slot;

      return (
        other !== undefined &&
        (laterJoinCount(slot) !== laterJoinCount(other) ||
          !Equal.equals(slot.nestedAssertions, other.nestedAssertions) ||
          !areSetEncodingsCompatible(slot, other))
      );
    })
  ) {
    throw new TypeError(
      "Set operation operands must have compatible encoded projections"
    );
  }
};

const coveredMarkers = (
  plan: ProjectionPlan,
  assertedValues: ReadonlyMap<string, string>
) => {
  const required = new Set<string>();
  const assertedMarkers = new Map<string, string>();

  for (const { alias, slot } of plan.columns) {
    const opposite = assertedValues.get(alias);

    for (const [index, marker] of (slot.markers ?? []).entries()) {
      if (opposite !== undefined && index < (slot.assertionMarkerCount ?? 0)) {
        assertedMarkers.set(marker, opposite);
      } else {
        required.add(marker);
      }
    }
  }

  for (const marker of required) {
    assertedMarkers.delete(marker);
  }

  return assertedMarkers;
};

const omittableSetMarkers = (plan: ProjectionPlan, other: ProjectionPlan) => {
  const markers = new Map<string, string>();
  const assertedValues = new Map<string, string>();

  for (const [key, field] of Object.entries(plan.fields)) {
    const opposite = Object.hasOwn(other.fields, key)
      ? other.fields[key]
      : undefined;

    if (
      field.assertionMarkerCount !== undefined &&
      opposite?.assertionMarkerCount !== undefined
    ) {
      assertedValues.set(field.alias, opposite.alias);
      continue;
    }

    if (field.inputs.length !== 2 || opposite?.inputs.length !== 1) {
      continue;
    }

    const { ast } = field.schema;

    if (
      field.assertionMarkerCount !== undefined ||
      ast.encoding !== undefined ||
      !nonNullScalar.has(ast._tag) ||
      !preservesNull(opposite.schema.ast)
    ) {
      continue;
    }

    const marker = field.inputs.find((input) => input !== field.alias);
    const column = plan.columns.find(({ alias }) => alias === marker);

    if (
      column === undefined ||
      column.slot.path.length !== 1 ||
      plan.columns.some(
        ({ alias, slot }) =>
          alias !== field.alias && slot.markers?.includes(column.alias) === true
      )
    ) {
      continue;
    }

    markers.set(column.alias, opposite.alias);
  }

  for (const [marker, opposite] of coveredMarkers(plan, assertedValues)) {
    markers.set(marker, opposite);
  }

  return markers;
};

const incompatibleLayout = () =>
  new TypeError(
    "Set operation operands must have the same SQL projection layout"
  );

export const alignSetProjection: (
  left: ProjectionPlan,
  right: ProjectionPlan,
  query: SelectStatement<Statement.Fragment>
) => SelectStatement<Statement.Fragment> = (left, right, query) => {
  if (
    sameProjectionLayout(
      projectionLayout(left.columns),
      projectionLayout(right.columns)
    )
  ) {
    assertCompatibleEncoding(left.columns, right.columns);

    return query;
  }

  const leftMarkers = omittableSetMarkers(left, right);
  const rightMarkers = omittableSetMarkers(right, left);

  const leftColumns = left.columns.filter(
    ({ alias }) => !leftMarkers.has(alias)
  );

  const rightColumns = right.columns.filter(
    ({ alias }) => !rightMarkers.has(alias)
  );

  if (
    !sameProjectionLayout(
      projectionLayout(leftColumns),
      projectionLayout(rightColumns)
    )
  ) {
    throw incompatibleLayout();
  }

  assertCompatibleEncoding(leftColumns, rightColumns);

  const source = "__eqb_set_operand";

  const rightProjections = new Map(
    leftColumns.map(({ alias }, index) => [alias, rightColumns[index]])
  );

  const reproject = ({ alias }: ProjectionColumn) => {
    const forValue = leftMarkers.get(alias);
    const projection = rightProjections.get(alias);
    const name = forValue ?? projection?.alias;

    if (name === undefined) {
      throw incompatibleLayout();
    }

    const column = {
      kind: "column",
      name,
      native: projection?.expression.native,
      table: source,
    } as const;

    return {
      alias,
      expression:
        forValue === undefined ? column : markerExpression(column, false),
    };
  };

  const [first, ...rest] = left.columns;

  return {
    from: { relation: { alias: source, kind: "subquery", query } },
    kind: "select",
    projections: [reproject(first), ...rest.map(reproject)],
  };
};

const remapDecode: (
  decode: Decode,
  mapping: readonly (readonly [string, string])[],
  marker: string | undefined
) => Decode = (decode, mapping, marker) => (row) =>
  missing(row, marker)
    ? Effect.succeed(null)
    : decode(
        Object.fromEntries(mapping.map(([name, alias]) => [name, row[alias]]))
      );

export const planProjection: (
  selection: Selection,
  sources: Readonly<Record<string, Source>>,
  nullable: ReadonlySet<string>,
  grouped: boolean
) => ProjectionPlan = (selection, sources, nullable, grouped) => {
  const columns: ProjectionPlan["columns"][number][] = [];
  const presence = new Map<string, string>();
  const markerAliases = new Map<string, string>();
  const fields: [string, ProjectionField][] = [];

  const relationNames = new Set(
    Object.keys(sources).map((key) => key.toLowerCase())
  );

  let markerIndex = 0;

  const allocatePresence = (source: Source) => {
    let name = `__eqb_presence_${markerIndex}`;

    while (relationNames.has(name)) {
      markerIndex += 1;
      name = `__eqb_presence_${markerIndex}`;
    }

    markerIndex += 1;
    presence.set(source.name, name);

    return name;
  };

  const add = (expression: SqlExpression, slot: ProjectionSlot) => {
    const alias = projectionAlias(columns.length);
    columns.push({ alias, expression, slot });

    return alias;
  };

  const findMarker = (source: Source, path: FieldPath) => {
    const cached = markerAliases.get(source.name);

    if (cached !== undefined || !nullable.has(source.name)) {
      return cached;
    }

    const table = allocatePresence(source);

    const alias = add(
      markerExpression({ kind: "column", name: table, table }, grouped),
      { path, role: "presence" }
    );

    markerAliases.set(source.name, alias);

    return alias;
  };

  const forwardField = (
    field: ProjectionField,
    mapping: ReadonlyMap<string, string>,
    marker: string | undefined
  ) => {
    const aliases = field.inputs.map((input) => {
      const alias = mapping.get(input);

      if (alias === undefined) {
        throw new TypeError("Derived SELECT lost a projected field");
      }

      return [input, alias] as const;
    });

    const alias = mapping.get(field.alias);

    if (alias === undefined) {
      throw new TypeError("Derived SELECT lost a projected column");
    }

    return {
      ...field,
      alias,
      decode: remapDecode(field.decode, aliases, marker),
      inputs: [
        ...aliases.map(([, input]) => input),
        ...(marker === undefined ? [] : [marker]),
      ],
      nullable: field.nullable || marker !== undefined,
    };
  };

  const projectTable = (source: Source, path: FieldPath) => {
    const marker = findMarker(source, path);
    const topLevel = path.length === 0;

    if (isDerivedSource(source)) {
      const { plan } = derivedDefinition(source);
      const start = columns.length;

      const mapping = new Map(
        plan.columns.map(({ alias }, index) => [
          alias,
          projectionAlias(start + index),
        ])
      );

      for (const { alias, expression, slot } of plan.columns) {
        const markers = slot.markers?.flatMap((input) => {
          const mapped = mapping.get(input);

          return mapped === undefined ? [] : [mapped];
        });

        const column = {
          kind: "column",
          name: alias,
          table: source.name,
          native: expression.native,
        } as const;

        add(
          slot.role === "presence" || slot.role === "inherited presence"
            ? inheritedMarker(column, grouped)
            : column,
          {
            ...slot,
            path: [...path, ...slot.path],
            markers: requiresMarkers(marker, markers),
          }
        );
      }

      if (topLevel) {
        for (const [key, field] of Object.entries(plan.fields)) {
          fields.push([key, forwardField(field, mapping, marker)]);
        }
      }

      return remapDecode(source.decodeRow, [...mapping], marker);
    }

    const mapping = Object.keys(source.select.fields)
      .toSorted()
      .flatMap((key) => {
        const column = source.c[key];

        if (column === undefined) {
          return [];
        }

        const node = toExpressionNode(column);

        const alias = add(node, {
          ...projectionEncoding(column.schema),
          markers: requiresMarkers(marker),
          path: [...path, key],
          role: "value",
        });

        if (topLevel) {
          const decode = Schema.decodeUnknownEffect(column.schema);
          fields.push([
            key,
            {
              alias,
              decode: (row) =>
                missing(row, marker)
                  ? Effect.succeed(null)
                  : decode(row[alias]),
              inputs: marker === undefined ? [alias] : [alias, marker],
              native: node.native,
              nullable: marker !== undefined,
              schema: column.schema,
            },
          ]);
        }

        return [[column.name, alias] as const];
      });

    return remapDecode(source.decodeRow, mapping, marker);
  };

  const projectItem = (key: string, item: SelectionItem) => {
    const path = [key];

    if (isSource(item)) {
      return projectTable(item, path);
    }

    const projectField = (field: ProjectionField) => {
      const projected = assertsNotNull(item) ? requireValue(field) : field;
      fields.push([key, projected]);

      return projected.decode;
    };

    const source =
      isColumn(item) && Object.hasOwn(sources, item.table.name)
        ? sources[item.table.name]
        : undefined;

    const projectionMarker = (asserted = false) =>
      source === undefined || (!asserted && preservesNull(item.schema.ast))
        ? undefined
        : findMarker(source, path);

    if (isColumn(item) && isDerivedSource(source)) {
      const field = derivedDefinition(source).plan.fields[item.key];

      if (field === undefined) {
        throw new TypeError(`Unknown derived SELECT column: ${item.key}`);
      }

      const marker = projectionMarker(field.assertionMarkerCount !== undefined);

      const inputs = field.inputs
        .filter((input) => input !== field.alias)
        .map(
          (input) =>
            [
              input,
              add(
                inheritedMarker(
                  { kind: "column", name: input, table: source.name },
                  grouped
                ),
                { path, role: "inherited presence" }
              ),
            ] as const
        );

      const markers = requiresMarkers(
        marker,
        inputs.map(([, alias]) => alias)
      );

      const alias = add(toExpressionNode(item), {
        ...projectionEncoding(field.resultSchema ?? field.schema),
        assertionMarkerCount: assertsNotNull(item)
          ? markers.length
          : field.assertionMarkerCount,
        markers,
        path,
        role: "value",
      });

      const mapping = new Map([[field.alias, alias], ...inputs]);

      return projectField(forwardField(field, mapping, marker));
    }

    const marker = projectionMarker();

    const expressionCanBeNull =
      isExpression(item) &&
      item.node.kind !== "jsonSubquery" &&
      item.references.some((column) => nullable.has(column.table.name));

    const node = toExpressionNode(item);

    const markers = requiresMarkers(marker);

    const alias = add(node, {
      ...projectionEncoding(item.schema),
      assertionMarkerCount: assertsNotNull(item) ? markers.length : undefined,
      markers,
      path,
      role: "value",
    });

    const decodeValue = Schema.decodeUnknownEffect(item.schema);

    const decode: Decode = (row) =>
      missing(row, marker) || (row[alias] === null && expressionCanBeNull)
        ? Effect.succeed(null)
        : decodeValue(row[alias]);

    return projectField({
      alias,
      decode,
      inputs: marker === undefined ? [alias] : [alias, marker],
      native: node.native,
      nullable: marker !== undefined || expressionCanBeNull,
      schema: item.schema,
    });
  };

  const decode = isSource(selection)
    ? projectTable(selection, [])
    : projectObject(
        Object.keys(selection)
          .toSorted()
          .flatMap((key) => {
            const item = selection[key];

            return item === undefined ? [] : [[key, projectItem(key, item)]];
          })
      );

  if (!Arr.isReadonlyArrayNonEmpty(columns)) {
    return {
      columns: [
        {
          expression: { kind: "numberLiteral", value: 1 },
          alias: projectionAlias(0),
          slot: { path: [], role: "empty projection" },
        },
      ],
      decode,
      fields: Object.fromEntries(fields),
      presence,
    };
  }

  return {
    columns,
    decode,
    fields: Object.fromEntries(fields),
    presence,
  };
};
