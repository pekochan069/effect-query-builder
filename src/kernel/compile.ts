import {
  bindSqlType,
  nativeDialects,
  sameNativeSqlType,
  sqlDialects,
  supportsNativeOperator,
} from "../sql-type.ts";
import type { SqlTypeDescriptor, SqlTypeUsage } from "../sql-type.ts";
import type {
  DeleteStatement,
  Expression,
  InsertConflict,
  InsertStatement,
  Join,
  Projection,
  QualifiedName,
  Relation,
  SelectStatement,
  Statement,
  UpdateStatement,
  WriteAssignment,
} from "./ast.ts";
import { UnsupportedDialectClauseError } from "./errors.ts";
import {
  allowsDialectSpecificSyntax,
  allowsPgRowLock,
  castLayout,
  emptyMembershipPredicate,
  normalizeFirstRowLimit,
  isValidSqlIdentifier,
  offsetOnlyLimit,
  projectionAlias,
  quoteWithDoubledDelimiter,
  renderTokens,
  rowLockMode,
  rowLockWait,
  stringLiteralStyle,
  supportsClause,
} from "./invariants.ts";
import type { SqlToken } from "./invariants.ts";

export type SqlDialect = "pg" | "sqlite" | "mysql";

type DialectProfile = SqlDialect | "portable" | "mariadb";

type WriteStatement<Raw = never> = Extract<
  Statement<Raw>,
  { kind: "insert" | "update" | "delete" }
>;

type ConditionalClause = "fullJoin" | `${WriteStatement["kind"]}Returning`;

export type CompilerToken<Raw> =
  | SqlToken
  | { readonly kind: "identifier"; readonly name: string }
  | { readonly kind: "raw"; readonly value: Raw };

type WriteToken<Raw> = (token: CompilerToken<Raw>) => void;

type NativeReader = NonNullable<SqlTypeDescriptor["read"]>;

type ApplyNativeRead<Raw> = (
  read: NativeReader,
  column: readonly CompilerToken<Raw>[]
) => Raw;

type ColumnExpression<Raw> = Extract<Expression<Raw>, { kind: "column" }>;

type JsonSubquery<Raw> = Extract<Expression<Raw>, { kind: "jsonSubquery" }>;

const nestedAlias = "__eqb_nested";

type ColumnQualifier =
  | { readonly kind: "sqliteReturning"; readonly column?: string }
  | { readonly kind: "replace"; readonly from: string; readonly to: string };

const joinSql = {
  cross: "CROSS JOIN",
  full: "FULL OUTER JOIN",
  inner: "INNER JOIN",
  left: "LEFT JOIN",
  right: "RIGHT JOIN",
} satisfies Record<Join["kind"], string>;

const pgJsonOperators = new Set<
  Extract<Expression, { kind: "binary" }>["operator"]
>(["->", "->>", "@>", "?"]);

const castParts = castLayout();

const operatorSymbol = /^[!#%&*+/<=>?@^`|~-]+$/u;
const unsafeOperator = /--|\/\*|\*\//u;
const pgOnlyOperatorCharacters = /[#?`]/u;

export type CompileTarget =
  | SqlDialect
  | { readonly dialect: SqlDialect; readonly compatibility: "portable" }
  | { readonly dialect: "mysql"; readonly mariadbReturning: boolean };

export const firstRowLimit = (limit: number | undefined) =>
  normalizeFirstRowLimit(
    limit,
    limit !== undefined && Number.isSafeInteger(limit)
  );

const orderPosition = (literal: string, dialect: SqlDialect | undefined) => {
  let text = literal.trim();

  if (dialect === "sqlite") {
    text = text.replaceAll(/\/\*.*?\*\//gsu, " ").trim();
  }

  while (text.startsWith("(") && text.endsWith(")")) {
    text = text.slice(1, -1).trim();
  }

  if (dialect === "sqlite") {
    text = text.replace(/^\+\s*/u, "");

    if (/^0x[\da-f]+$/iu.test(text)) {
      return Number(text);
    }
  }

  return /^\d+$/u.test(text) ? Number(text) : undefined;
};

const projectOrder = <Raw>(
  query: SelectStatement<Raw>,
  prefix: string,
  strictDistinct: boolean,
  dialect: SqlDialect | undefined
) => {
  const orderBy = (query.sets?.length ?? 0) > 0 ? undefined : query.orderBy;

  if (orderBy === undefined) {
    return { orderBy, query };
  }

  const [first, ...rest] = query.projections;

  const projections: [Projection<Raw>, ...Projection<Raw>[]] = [first, ...rest];

  const aliases = new Set(query.projections.map(({ alias }) => alias));
  const order: { alias: string; direction: "asc" | "desc" }[] = [];

  for (const [index, { direction, expression, literal }] of orderBy.entries()) {
    const position =
      literal === undefined ? undefined : orderPosition(literal, dialect);

    if (position !== undefined) {
      const alias = query.projections[position - 1]?.alias;

      if (alias === undefined) {
        return { orderBy: undefined, query };
      }

      order.push({ alias, direction });
      continue;
    }

    const projected = projections.find((projection) => {
      const candidate = projection.expression;

      return (
        candidate === expression ||
        (expression.kind === "column" &&
          ((candidate.kind === "column" &&
            candidate.name === expression.name &&
            candidate.table === expression.table) ||
            (expression.table === undefined &&
              projection.alias === expression.name)))
      );
    });

    if (projected?.alias !== undefined) {
      order.push({ alias: projected.alias, direction });
      continue;
    }

    if (query.distinct === true) {
      if (strictDistinct) {
        throw new UnsupportedDialectClauseError(
          "An ordered MySQL multiset with DISTINCT requires projected ORDER BY expressions"
        );
      }

      return { orderBy: undefined, query };
    }

    let alias: string;
    let nextIndex = index;

    do {
      alias = `${prefix}${nextIndex}`;
      nextIndex += 1;
    } while (aliases.has(alias));

    aliases.add(alias);
    projections.push({ alias, expression });
    order.push({ alias, direction });
  }

  const sort = ({ alias, direction }: (typeof order)[number]) => ({
    direction,
    expression: { kind: "column" as const, name: alias },
  });

  const [head, ...tail] = order;

  const ordered =
    head === undefined ? undefined : ([sort(head), ...tail.map(sort)] as const);

  return {
    orderBy: order,
    query: { ...query, orderBy: ordered, projections },
  };
};

const jsonAggregates = {
  pg: "json_agg",
  mysql: "JSON_ARRAYAGG",
  sqlite: "json_group_array",
} satisfies Record<SqlDialect, string>;

const jsonObjects = {
  pg: "json_build_object",
  mysql: "JSON_OBJECT",
  sqlite: "json_object",
} satisfies Record<SqlDialect, string>;

class Compiler<Raw> {
  readonly #dialect: SqlDialect | undefined;
  readonly #profile: DialectProfile | undefined;
  #write: WriteToken<Raw>;
  readonly #applyNativeRead?: ApplyNativeRead<Raw>;
  #qualifier?: ColumnQualifier;
  #updatingConflict?: "doUpdate" | "duplicateKeyUpdate";

  constructor(
    target: CompileTarget | undefined,
    write: WriteToken<Raw>,
    applyNativeRead?: ApplyNativeRead<Raw>
  ) {
    this.#write = write;
    this.#applyNativeRead = applyNativeRead;

    switch (target) {
      case undefined: {
        break;
      }

      case "pg":
      case "sqlite":
      case "mysql": {
        this.#dialect = target;
        this.#profile = target;
        break;
      }

      default: {
        this.#dialect = target.dialect;

        if ("mariadbReturning" in target) {
          this.#profile = target.mariadbReturning ? "mariadb" : "mysql";
        } else {
          this.#profile = "portable";
        }
      }
    }
  }

  get dialect() {
    return this.#dialect;
  }

  compile(statement: Statement<Raw>) {
    switch (statement.kind) {
      case "select": {
        this.#selectResult(statement);
        break;
      }

      case "insert": {
        this.#insert(statement);
        break;
      }

      case "update": {
        this.#update(statement);
        break;
      }

      case "delete": {
        this.#delete(statement);
        break;
      }

      case "createTable": {
        this.#createTable(statement);
        break;
      }

      case "dropTable": {
        this.#text(
          statement.ifExists === true ? "DROP TABLE IF EXISTS " : "DROP TABLE "
        );
        this.#qualifiedName(statement.table);
        break;
      }

      default: {
        const unhandled: never = statement;
        throw new TypeError(`Unsupported statement: ${String(unhandled)}`);
      }
    }
  }

  #text(text: string) {
    this.#write({ kind: "text", text });
  }

  #list<T>(items: readonly T[], write: (item: T) => void) {
    for (const [index, item] of items.entries()) {
      if (index > 0) {
        this.#text(", ");
      }

      write(item);
    }
  }

  #identifier(name: string) {
    if (!isValidSqlIdentifier(name)) {
      throw new TypeError(
        "SQL identifiers must be non-empty and contain no NUL"
      );
    }

    if (this.#dialect === undefined) {
      if (name.includes(".")) {
        throw new TypeError(
          "Use toFragment(dialect) for SQL identifiers containing dots"
        );
      }

      this.#write({ kind: "identifier", name });

      return;
    }

    const delimiter = this.#dialect === "mysql" ? "`" : '"';
    this.#text(quoteWithDoubledDelimiter(name, delimiter));
  }

  #qualifiedName(name: QualifiedName) {
    if (name.schema !== undefined) {
      this.#identifier(name.schema);
      this.#text(".");
    }

    this.#identifier(name.name);
  }

  #stringLiteral(value: string) {
    if (this.#dialect === undefined) {
      this.#write({ kind: "bind", value });

      return;
    }

    const style = stringLiteralStyle(this.#dialect, value);

    switch (style) {
      case "mysqlHex": {
        const hex = Array.from(new TextEncoder().encode(value), (byte) =>
          byte.toString(16).padStart(2, "0")
        ).join("");

        this.#text(`_utf8mb4 X'${hex}'`);

        return;
      }

      case "unsupportedNul": {
        throw new TypeError(
          `${this.#dialect} string literals cannot contain NUL`
        );
      }

      case "postgresEscape": {
        this.#text(
          `E${quoteWithDoubledDelimiter(value.replaceAll("\\", "\\\\"), "'")}`
        );

        return;
      }

      case "quoted": {
        this.#text(quoteWithDoubledDelimiter(value, "'"));
        break;
      }

      default: {
        const unhandled: never = style;
        throw new TypeError(
          `Unsupported SQL literal style: ${String(unhandled)}`
        );
      }
    }
  }

  #numberLiteral(value: number) {
    if (!Number.isFinite(value)) {
      throw new RangeError("Numeric SQL literals must be finite");
    }

    this.#text(String(value));
  }

  #booleanLiteral(value: boolean) {
    if (this.#dialect === "sqlite") {
      this.#text(value ? "1" : "0");
    } else {
      this.#text(value ? "TRUE" : "FALSE");
    }
  }

  #binary(expression: Extract<Expression<Raw>, { kind: "binary" }>) {
    const { operator, left, right } = expression;
    const jsonOperator = pgJsonOperators.has(operator);

    if (jsonOperator || operator === "ILIKE") {
      this.#requireDialect(operator, "pg");
    }

    if (!(jsonOperator || operator === "AND" || operator === "OR")) {
      this.#nativeOperator(operator, left, right);
    }

    this.#infix(operator, left, right);
  }

  #nativeOperator(
    operator: string,
    left: Expression<Raw>,
    right: Expression<Raw>,
    custom = false
  ) {
    if (!custom && left.native === undefined && right.native === undefined) {
      return;
    }

    const allowed = sqlDialects.filter((dialect) => {
      const leftType = left.native?.declaration[dialect];
      const rightType = right.native?.declaration[dialect];

      return (
        (!custom && leftType === undefined && rightType === undefined) ||
        supportsNativeOperator(operator, leftType, rightType)
      );
    });

    this.#requireNativeDialects(
      `Operator ${operator} for these native SQL operands`,
      allowed
    );
  }

  #infix(operator: string, left: Expression<Raw>, right: Expression<Raw>) {
    this.#text("(");
    this.#expression(left);
    this.#text(` ${operator} `);
    this.#expression(right);
    this.#text(")");
  }

  #cast(operand: Expression<Raw>, target: Raw) {
    for (const part of castParts) {
      switch (part) {
        case "operand": {
          this.#expression(operand);
          break;
        }

        case "target": {
          this.#write({ kind: "raw", value: target });
          break;
        }

        default: {
          this.#text(part);
        }
      }
    }
  }

  #column(expression: ColumnExpression<Raw>) {
    const qualifier = this.#qualifier;
    let schema = expression.table;

    if (qualifier?.kind === "sqliteReturning") {
      schema = undefined;
    } else if (qualifier?.kind === "replace" && schema === qualifier.from) {
      schema = qualifier.to;
    }

    this.#qualifiedName({ name: expression.name, schema });
  }

  #expression(expression: Expression<Raw>) {
    if (expression.native !== undefined) {
      const name =
        expression.kind === "column"
          ? `${expression.table === undefined ? "" : `${expression.table}.`}${expression.name}`
          : "Native SQL expression";

      this.#requireNativeDialects(name, nativeDialects(expression.native));
    }

    if (expression.kind === "nativeParameter") {
      this.#requireDialect("Native SQL parameter binding", ...sqlDialects);

      const descriptor =
        this.#dialect === undefined
          ? undefined
          : expression.native.declaration[this.#dialect];

      const value = bindSqlType(expression.value, descriptor);

      if (descriptor?.castTarget === undefined) {
        this.#write({ kind: "bind", value });
      } else {
        this.#cast({ kind: "parameter", value }, descriptor.castTarget);
      }

      return;
    }

    if (expression.kind === "sqlOperator") {
      const { operator, left, right } = expression;

      if (!operatorSymbol.test(operator) || unsafeOperator.test(operator)) {
        throw new TypeError(`Invalid SQL operator: ${operator}`);
      }

      if (pgOnlyOperatorCharacters.test(operator)) {
        this.#requireDialect(operator, "pg");
      }

      this.#nativeOperator(operator, left, right, true);
      this.#infix(operator, left, right);

      return;
    }

    if (expression.kind === "cast") {
      this.#requireDialect("CAST", ...sqlDialects);

      const target =
        this.#dialect === undefined
          ? undefined
          : expression.native.declaration[this.#dialect]?.castTarget;

      if (target === undefined) {
        throw new UnsupportedDialectClauseError(
          `No CAST target for the ${this.#profile} dialect profile`
        );
      }

      this.#cast(expression.operand, target);

      return;
    }

    this.#basicExpression(expression);
  }

  #basicExpression(
    expression: Exclude<
      Expression<Raw>,
      { readonly kind: "nativeParameter" | "cast" | "sqlOperator" }
    >
  ) {
    switch (expression.kind) {
      case "column": {
        this.#column(expression);

        return;
      }

      case "incomingColumn": {
        this.#incomingColumn(expression.name);

        return;
      }

      case "parameter": {
        this.#write({ kind: "bind", value: expression.value });

        return;
      }

      case "stringLiteral": {
        this.#stringLiteral(expression.value);

        return;
      }

      case "numberLiteral": {
        this.#numberLiteral(expression.value);

        return;
      }

      case "booleanLiteral": {
        this.#booleanLiteral(expression.value);

        return;
      }

      case "nullLiteral": {
        this.#text("NULL");

        return;
      }

      case "defaultValue": {
        this.#requireDialect("DEFAULT in VALUES", "pg", "mysql");
        this.#text("DEFAULT");

        return;
      }

      case "binary": {
        this.#binary(expression);

        return;
      }

      case "sqliteJson": {
        this.#requireDialect(expression.name, "sqlite");
        this.#text(`${expression.name}(`);
        this.#expression(expression.operand);
        this.#text(", ");
        this.#expression(expression.path);
        this.#text(")");

        return;
      }

      case "not": {
        this.#text("(NOT ");
        this.#expression(expression.operand);
        this.#text(")");

        return;
      }

      case "nullCheck": {
        this.#nullCheck(expression);

        return;
      }

      case "in": {
        this.#inPredicate(expression);

        return;
      }

      case "between": {
        this.#nativeOperator(">=", expression.operand, expression.lower);
        this.#nativeOperator("<=", expression.operand, expression.upper);
        this.#text("(");
        this.#expression(expression.operand);
        this.#text(" BETWEEN ");
        this.#expression(expression.lower);
        this.#text(" AND ");
        this.#expression(expression.upper);
        this.#text(")");

        return;
      }

      case "aggregate": {
        this.#aggregate(expression);

        return;
      }

      case "caseWhen": {
        this.#text("CASE WHEN ");
        this.#expression(expression.condition);
        this.#text(" THEN ");
        this.#expression(expression.result);
        this.#text(" END");

        return;
      }

      case "raw": {
        this.#write({ kind: "raw", value: expression.value });

        return;
      }

      case "subquery": {
        this.#subquery(expression.query);

        return;
      }

      case "jsonSubquery": {
        this.#withQualifier(undefined, () => {
          this.#jsonSubquery(expression);
        });

        return;
      }

      default: {
        const unhandled: never = expression;
        throw new TypeError(`Unsupported expression: ${String(unhandled)}`);
      }
    }
  }

  #nullCheck({
    operand,
    negate,
  }: Extract<Expression<Raw>, { kind: "nullCheck" }>) {
    this.#text("(");
    this.#expression(operand);
    this.#text(negate === true ? " IS NOT NULL)" : " IS NULL)");
  }

  #inPredicate({
    operand,
    values,
    negate,
  }: Extract<Expression<Raw>, { kind: "in" }>) {
    const emptyPredicate =
      "kind" in values
        ? ""
        : emptyMembershipPredicate(values.length, negate === true);

    if (emptyPredicate !== "") {
      this.#text(emptyPredicate);

      return;
    }

    this.#text("(");
    this.#expression(operand);
    this.#text(negate === true ? " NOT IN " : " IN ");

    if ("kind" in values) {
      this.#subquery(values);
    } else {
      this.#text("(");
      this.#list(values, (value) => {
        this.#nativeOperator("=", operand, value);
        this.#expression(value);
      });
      this.#text(")");
    }

    this.#text(")");
  }

  #aggregate({
    name,
    operand,
    distinct,
  }: Extract<Expression<Raw>, { kind: "aggregate" }>) {
    this.#text(`${name}(`);

    if (operand === undefined) {
      if (name !== "COUNT" || distinct === true) {
        throw new TypeError(`${name} requires an aggregate operand`);
      }

      this.#text("*");
    } else {
      if (distinct === true) {
        this.#text("DISTINCT ");
      }

      this.#expression(operand);
    }

    this.#text(")");
  }

  #nativeReader(native: SqlTypeUsage<Raw> | undefined) {
    const declaration = native?.declaration;

    if (
      this.#dialect === undefined &&
      declaration !== undefined &&
      Object.values(declaration).some(
        (descriptor) => descriptor?.read !== undefined
      )
    ) {
      throw new UnsupportedDialectClauseError(
        "Use toFragment(dialect) to apply a native SQL read hook"
      );
    }

    const descriptor =
      this.#dialect === undefined ? undefined : declaration?.[this.#dialect];

    return descriptor?.read?.bind(descriptor);
  }

  #captureExpression(expression: Expression<Raw>) {
    const write = this.#write;
    const tokens: CompilerToken<Raw>[] = [];
    this.#write = (token) => {
      tokens.push(token);
    };

    try {
      this.#expression(expression);
    } finally {
      this.#write = write;
    }

    return tokens;
  }

  #readValue(tokens: readonly CompilerToken<Raw>[], read: NativeReader) {
    if (this.#applyNativeRead === undefined) {
      throw new TypeError("Native SQL read hooks require a fragment compiler");
    }

    this.#text("CASE WHEN ");

    for (const token of tokens) {
      this.#write(token);
    }

    this.#text(
      this.#dialect === "pg" ? " IS NOT DISTINCT FROM NULL" : " IS NULL"
    );
    this.#text(" THEN NULL ELSE (");
    this.#write({ kind: "raw", value: this.#applyNativeRead(read, tokens) });
    this.#text(") END");
  }

  #readExpression(expression: Expression<Raw>) {
    const read = this.#nativeReader(expression.native);

    if (read === undefined) {
      this.#expression(expression);

      return;
    }

    if (expression.kind === "column" || this.#profile === "mariadb") {
      this.#readValue(this.#captureExpression(expression), read);

      return;
    }

    const table = "__eqb_read";
    const name = "value";
    this.#text("(SELECT ");
    this.#withQualifier(undefined, () => {
      this.#readValue(
        this.#captureExpression({ kind: "column", name, table }),
        read
      );
    });
    this.#text(" FROM (SELECT ");
    this.#expression(expression);
    this.#alias(name);

    if (this.#qualifier?.kind === "sqliteReturning") {
      this.#text(", ");

      if (this.#qualifier.column === undefined) {
        this.#text("rowid");
      } else {
        this.#identifier(this.#qualifier.column);
      }

      this.#alias("__eqb_row");
    }

    if (this.#dialect === "sqlite") {
      this.#text(`${offsetOnlyLimit("sqlite")} OFFSET 0`);
    }

    this.#text(")");
    this.#alias(table);
    this.#text(")");
  }

  #nameProjections(
    projections: readonly Projection<Raw>[],
    orderBy?: SelectStatement<Raw>["orderBy"]
  ) {
    const reserved = new Set<string>();

    const reserve = (name: string) => {
      reserved.add(this.#dialect === "pg" ? name : name.toLowerCase());
    };

    for (const { alias } of projections) {
      if (alias !== undefined) {
        reserve(alias);
      }
    }

    for (const { expression } of orderBy ?? []) {
      if (expression.kind === "column" && expression.table === undefined) {
        reserve(expression.name);
      }
    }

    let nextIndex = 0;

    return projections.map((projection) => {
      let { alias } = projection;

      if (alias === undefined) {
        do {
          alias = projectionAlias(nextIndex);
          nextIndex += 1;
        } while (reserved.has(alias));
      }

      return { ...projection, alias };
    });
  }

  #projections(
    projections: readonly Projection<Raw>[],
    orderBy?: SelectStatement<Raw>["orderBy"],
    applyRead = false
  ) {
    this.#list(
      this.#nameProjections(projections, orderBy),
      ({ alias, expression }) => {
        if (applyRead) {
          this.#readExpression(expression);
        } else {
          this.#expression(expression);
        }

        this.#alias(alias);
      }
    );
  }

  #relation(relation: Relation<Raw>) {
    if (relation.presence !== undefined) {
      this.#text("(");
    }

    if (relation.kind === "table") {
      for (const column of relation.nativeColumns ?? []) {
        this.#requireNativeDialects(
          `${relation.name.name}.${column.name}`,
          column.dialects
        );
      }

      this.#qualifiedName(relation.name);
    } else {
      this.#subquery(relation.query);
    }

    if (relation.alias !== undefined) {
      this.#alias(relation.alias);
    }

    if (relation.presence !== undefined) {
      this.#text(" CROSS JOIN (SELECT 1 AS ");
      this.#identifier(relation.presence);
      this.#text(")");
      this.#alias(relation.presence);
      this.#text(")");
    }
  }

  #alias(alias: string) {
    this.#text(" AS ");
    this.#identifier(alias);
  }

  #requireNativeDialects(sql: string, dialects: readonly SqlDialect[]) {
    if (sqlDialects.every((dialect) => dialects.includes(dialect))) {
      return;
    }

    this.#requireDialect(sql, ...dialects);
  }

  #requireDialect(sql: string, ...dialects: readonly SqlDialect[]) {
    const dialect = this.#dialect;

    if (dialect === undefined) {
      throw new UnsupportedDialectClauseError(
        `Use toFragment(dialect) for ${sql}`
      );
    }

    if (
      !allowsDialectSpecificSyntax(
        dialect,
        this.#profile === "portable",
        dialects
      )
    ) {
      throw new UnsupportedDialectClauseError(
        `${sql} is unsupported by the ${this.#profile} dialect profile`
      );
    }
  }

  #requireClause(clause: ConditionalClause, sql: string) {
    if (this.#profile === undefined) {
      throw new UnsupportedDialectClauseError(
        `Use toFragment(dialect) for ${sql}`
      );
    }

    if (!supportsClause(this.#profile, clause)) {
      throw new UnsupportedDialectClauseError(
        `${sql} is unsupported by the ${this.#profile} dialect profile`
      );
    }
  }

  #join(join: Join<Raw>) {
    const keyword = joinSql[join.kind];

    if (join.kind === "full") {
      this.#requireClause("fullJoin", keyword);
    }

    this.#text(` ${keyword} `);
    this.#relation(join.relation);

    if (join.kind !== "cross") {
      this.#text(" ON ");
      this.#expression(join.on);
    }
  }

  #subquery(query: SelectStatement<Raw>) {
    const updatingConflict = this.#updatingConflict;
    this.#updatingConflict = undefined;
    this.#text("(");

    try {
      this.#withQualifier(undefined, () => {
        this.#select(query);
      });
    } finally {
      this.#updatingConflict = updatingConflict;
    }

    this.#text(")");
  }

  #resultSubquery(query: SelectStatement<Raw>, readsNative: boolean) {
    const dialect = this.#dialect;

    if (!readsNative || (dialect !== "sqlite" && dialect !== "mysql")) {
      this.#subquery(query);

      return;
    }

    if ((query.sets?.length ?? 0) === 0) {
      this.#subquery({ ...query, offset: query.offset ?? 0 });

      return;
    }

    this.#text("(SELECT * FROM ");
    this.#subquery(query);
    this.#alias("__eqb_raw");
    this.#text(`${offsetOnlyLimit(dialect)} OFFSET 0)`);
  }

  #jsonObject(columns: JsonSubquery<Raw>["columns"]) {
    if (this.#dialect === "pg" && columns.length > 50) {
      this.#text("(");

      for (let index = 0; index < columns.length; index += 50) {
        if (index > 0) {
          this.#text(" || ");
        }

        this.#jsonObjectFields(columns.slice(index, index + 50));
        this.#text("::jsonb");
      }

      this.#text(")");

      return;
    }

    this.#jsonObjectFields(columns);
  }

  #jsonObjectFields(columns: readonly JsonSubquery<Raw>["columns"][number][]) {
    const fn = jsonObjects[this.#dialect ?? "sqlite"];
    this.#text(`${fn}(`);
    this.#list(columns, ({ alias, native, transport }) => {
      this.#stringLiteral(alias);
      this.#text(", ");
      const wrap = this.#dialect === "sqlite" && transport === "json";

      const column = {
        kind: "column",
        name: alias,
        native,
        table: nestedAlias,
      } as const;

      if (transport === "bigint") {
        this.#text("CAST(");
        this.#readExpression(column);
        this.#text(this.#dialect === "mysql" ? " AS CHAR)" : " AS TEXT)");

        return;
      }

      if (wrap) {
        this.#text("json(");
      }

      this.#readExpression(column);

      if (wrap) {
        this.#text(")");
      }
    });
    this.#text(")");
  }

  #jsonSubquery({ cardinality, columns, query }: JsonSubquery<Raw>) {
    this.#requireDialect("Nested JSON projection", "pg", "sqlite", "mysql");

    const readsNative = columns.some(
      ({ native }) => this.#nativeReader(native) !== undefined
    );

    if (cardinality === "one") {
      const compound = (query.sets?.length ?? 0) > 0;
      const limit = firstRowLimit(query.limit);

      this.#text("(SELECT ");
      this.#jsonObject(columns);
      this.#text(" FROM ");
      this.#resultSubquery(compound ? query : { ...query, limit }, readsNative);
      this.#alias(nestedAlias);

      if (compound) {
        this.#text(" LIMIT 1");
      }

      this.#text(this.#dialect === "pg" ? ")::jsonb" : ")");

      return;
    }

    const mysql = this.#dialect === "mysql";

    const { orderBy, query: input } = mysql
      ? projectOrder(query, "__eqb_nested_order_", true, this.#dialect)
      : { orderBy: undefined, query };

    const aggregate = jsonAggregates[this.#dialect ?? "sqlite"];

    this.#text(mysql ? "COALESCE((SELECT " : "(SELECT ");

    if (this.#dialect === "pg") {
      this.#text("COALESCE(");
    }

    this.#text(`${aggregate}(`);
    this.#jsonObject(columns);
    this.#text(")");

    if (orderBy !== undefined) {
      this.#text(" OVER (ORDER BY ");
      this.#list(orderBy, ({ alias, direction }) => {
        this.#column({ kind: "column", name: alias, table: nestedAlias });
        this.#text(direction === "asc" ? " ASC" : " DESC");
      });
      this.#text(" ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)");
    } else if (this.#dialect === "pg") {
      this.#text(", '[]')");
    }

    this.#text(" FROM ");
    this.#resultSubquery(input, readsNative);
    this.#alias(nestedAlias);

    if (orderBy !== undefined) {
      this.#text(" LIMIT 1");
    }

    if (mysql) {
      this.#text("), JSON_ARRAY())");
    } else {
      this.#text(this.#dialect === "pg" ? ")::jsonb" : ")");
    }
  }

  #withQualifier(qualifier: ColumnQualifier | undefined, render: () => void) {
    const current = this.#qualifier;
    this.#qualifier = qualifier;

    try {
      render();
    } finally {
      this.#qualifier = current;
    }
  }

  #predicate(
    clause: "WHERE" | "HAVING",
    expression: Expression<Raw> | undefined
  ) {
    if (expression !== undefined) {
      this.#text(` ${clause} `);
      this.#expression(expression);
    }
  }

  #limitValue(keyword: "LIMIT" | "OFFSET", value: number) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${keyword} must be a non-negative safe integer`);
    }

    this.#text(` ${keyword} ${value}`);
  }

  #groupOrOrderExpression(expression: Expression<Raw>) {
    const isLiteral =
      expression.kind === "numberLiteral" ||
      expression.kind === "booleanLiteral" ||
      expression.kind === "stringLiteral" ||
      expression.kind === "nullLiteral";

    if (isLiteral) {
      this.#text("CASE WHEN 1 = 1 THEN ");
    }

    this.#expression(expression);

    if (isLiteral) {
      this.#text(" END");
    }
  }

  #select(query: SelectStatement<Raw>) {
    if (query.dialect !== undefined) {
      this.#requireDialect(`SELECT scoped to ${query.dialect}`, query.dialect);
    }

    const sets = query.sets ?? [];

    const dialects =
      this.#dialect === undefined ? sqlDialects : [this.#dialect];

    for (const { query: right } of sets) {
      for (const [index, { expression }] of query.projections.entries()) {
        const leftNative = expression.native;
        const rightNative = right.projections[index]?.expression.native;

        for (const dialect of dialects) {
          if (
            !sameNativeSqlType(
              leftNative?.declaration[dialect],
              rightNative?.declaration[dialect]
            )
          ) {
            throw new UnsupportedDialectClauseError(
              `Set operation operands must have matching native SQL types on ${dialect}`
            );
          }
        }
      }
    }

    if (query.with !== undefined) {
      this.#text("WITH ");
      this.#list(query.with, (cte) => {
        this.#identifier(cte.name);
        this.#text(" AS ");
        this.#subquery(cte.query);
      });
      this.#text(" ");
    }

    for (const _ of sets) {
      this.#text("SELECT * FROM (");
    }

    this.#selectBody(query);

    for (const { operator, query: right } of sets) {
      this.#text(")");
      this.#alias("__eqb_set_left");
      this.#text(` ${operator} SELECT * FROM `);
      this.#subquery(right);
      this.#alias("__eqb_set_right");
    }
  }

  #selectResult(query: SelectStatement<Raw>) {
    if (
      !query.projections.some(
        ({ expression }) => this.#nativeReader(expression.native) !== undefined
      )
    ) {
      this.#select(query);

      return;
    }

    const [first, ...rest] = this.#nameProjections(
      query.projections,
      query.orderBy
    );

    if (first === undefined) {
      throw new TypeError("A SELECT requires a projection");
    }

    const { orderBy, query: input } = projectOrder<Raw>(
      { ...query, projections: [first, ...rest] },
      "__eqb_result_order_",
      false,
      this.#dialect
    );

    const table = "__eqb_result";

    this.#text("SELECT ");
    this.#projections(
      [first, ...rest].map(({ alias, expression }) => ({
        alias,
        expression: {
          kind: "column",
          name: alias,
          native: expression.native,
          table,
        },
      })),
      undefined,
      true
    );
    this.#text(" FROM ");
    this.#resultSubquery(input, true);
    this.#alias(table);

    if (orderBy !== undefined) {
      this.#text(" ORDER BY ");
      this.#list(orderBy, ({ alias, direction }) => {
        this.#column({ kind: "column", name: alias, table });
        this.#text(direction === "asc" ? " ASC" : " DESC");
      });
    }
  }

  #selectBody(query: SelectStatement<Raw>) {
    const { distinct } = query;

    this.#text("SELECT ");

    if (distinct === true) {
      this.#text("DISTINCT ");
    } else if (distinct !== undefined && distinct !== false) {
      this.#requireDialect("DISTINCT ON", "pg");
      this.#text("DISTINCT ON (");
      this.#list(distinct, (expression) => {
        this.#groupOrOrderExpression(expression);
      });
      this.#text(") ");
    }

    this.#projections(query.projections, query.orderBy);

    if (query.from !== undefined) {
      this.#text(" FROM ");
      this.#relation(query.from.relation);

      for (const join of query.from.joins ?? []) {
        this.#join(join);
      }
    }

    this.#predicate("WHERE", query.where);

    if (query.groupBy !== undefined) {
      this.#text(" GROUP BY ");
      this.#list(query.groupBy, (expression) => {
        this.#groupOrOrderExpression(expression);
      });
    }

    this.#predicate("HAVING", query.having);

    if (query.orderBy !== undefined) {
      this.#text(" ORDER BY ");
      this.#list(query.orderBy, ({ direction, expression }) => {
        this.#groupOrOrderExpression(expression);
        this.#text(direction === "asc" ? " ASC" : " DESC");
      });
    }

    const { limit, offset } = query;

    if (limit !== undefined) {
      this.#limitValue("LIMIT", limit);
    } else if (offset !== undefined) {
      this.#text(offsetOnlyLimit(this.#dialect ?? "portable"));
    }

    if (offset !== undefined) {
      this.#limitValue("OFFSET", offset);
    }

    if (query.lock !== undefined) {
      const mode = rowLockMode(query.lock.mode);
      this.#requireDialect(mode, "pg", "mysql");

      if (
        this.#dialect === "pg" &&
        !allowsPgRowLock(
          distinct !== undefined && distinct !== false,
          query.groupBy !== undefined,
          query.having !== undefined
        )
      ) {
        throw new UnsupportedDialectClauseError(
          `PostgreSQL ${mode} requires a SELECT without DISTINCT, GROUP BY, or HAVING`
        );
      }

      this.#text(` ${mode}${rowLockWait(query.lock.wait)}`);
    }
  }

  #returning(statement: WriteStatement<Raw>) {
    const { returning } = statement;

    if (returning !== undefined) {
      this.#requireClause(`${statement.kind}Returning`, "RETURNING");
      this.#text(" RETURNING ");

      if (this.#dialect === "sqlite") {
        this.#withQualifier(
          {
            kind: "sqliteReturning",
            column: statement.returningCorrelationColumn,
          },
          () => {
            this.#projections(returning, undefined, true);
          }
        );
      } else {
        this.#projections(returning, undefined, true);
      }
    }
  }

  #insert(statement: InsertStatement<Raw>) {
    this.#text("INSERT INTO ");
    this.#qualifiedName(statement.table);

    const { conflict, table } = statement;

    const targetName =
      this.#dialect === "sqlite" ? table.name.toLowerCase() : table.name;

    const qualify = conflict?.kind === "doUpdate" && targetName === "excluded";
    const targetAlias = "__eqb_insert_target";

    if (qualify) {
      this.#alias(targetAlias);
    }

    this.#insertSource(statement);

    this.#withQualifier(
      qualify
        ? { kind: "replace", from: table.name, to: targetAlias }
        : undefined,
      () => {
        if (conflict !== undefined) {
          this.#conflict(conflict);
        }

        this.#returning(statement);
      }
    );
  }

  #incomingColumn(name: string) {
    if (this.#updatingConflict === "doUpdate") {
      this.#qualifiedName({ name, schema: "excluded" });
    } else if (this.#updatingConflict === "duplicateKeyUpdate") {
      this.#text("VALUES(");
      this.#identifier(name);
      this.#text(")");
    } else {
      throw new UnsupportedDialectClauseError(
        "Incoming columns require an upsert assignment"
      );
    }
  }

  #conflict(conflict: InsertConflict<Raw>) {
    if (conflict.kind === "duplicateKeyUpdate") {
      this.#requireDialect("ON DUPLICATE KEY UPDATE", "mysql");
      this.#text(" ON DUPLICATE KEY UPDATE ");
    } else {
      this.#requireDialect("ON CONFLICT", "pg", "sqlite");
      this.#text(" ON CONFLICT");

      if (conflict.columns !== undefined) {
        this.#text(" (");
        this.#list(conflict.columns, (column) => {
          this.#identifier(column);
        });
        this.#text(")");
      }

      if (conflict.kind === "doNothing") {
        this.#text(" DO NOTHING");

        return;
      }

      this.#text(" DO UPDATE SET ");
    }

    this.#updatingConflict = conflict.kind;

    try {
      this.#assignments(conflict.assignments);
    } finally {
      this.#updatingConflict = undefined;
    }
  }

  #insertSource(statement: InsertStatement<Raw>) {
    if ("defaultRows" in statement) {
      if (statement.conflict !== undefined) {
        this.#requireDialect("Upsert with default-only INSERT", "pg", "mysql");
      }

      this.#defaultInsert(statement.defaultRows, statement.defaultColumn);

      return;
    }

    this.#text(" (");
    this.#list(statement.columns, (column) => {
      this.#identifier(column);
    });
    this.#text(") ");

    if ("select" in statement) {
      this.#insertSelect(statement);
    } else {
      this.#text("VALUES ");
      this.#list(statement.rows, (row) => {
        if (row.length !== statement.columns.length) {
          throw new TypeError("Each INSERT row must match the column count");
        }

        this.#text("(");
        this.#list(row, (value) => {
          this.#expression(value);
        });
        this.#text(")");
      });
    }
  }

  #insertSelect(
    statement: Extract<InsertStatement<Raw>, { readonly select: unknown }>
  ) {
    const { conflict, select, table } = statement;
    const dialect = this.#dialect;

    if (
      conflict === undefined ||
      (dialect !== "sqlite" && dialect !== "mysql")
    ) {
      this.#select(select);

      return;
    }

    if (dialect === "sqlite" && (select.sets?.length ?? 0) === 0) {
      this.#select({
        ...select,
        where: select.where ?? { kind: "booleanLiteral", value: true },
      });

      return;
    }

    const alias = "__eqb_upsert_source";

    this.#text("SELECT * FROM ");
    this.#subquery(select);
    this.#alias(table.name.toLowerCase() === alias ? `${alias}_1` : alias);

    if (dialect === "sqlite") {
      this.#text(" WHERE 1");
    }
  }

  #defaultInsert(count: number, column: string | undefined) {
    if (!Number.isSafeInteger(count) || count < 1) {
      throw new TypeError("INSERT requires at least one row");
    }

    if (this.#dialect === "mysql") {
      this.#text(` () VALUES ()${", ()".repeat(count - 1)}`);
    } else if (count === 1) {
      this.#text(" DEFAULT VALUES");
    } else {
      this.#requireDialect("Bulk default-only INSERT", "pg");

      if (column === undefined) {
        throw new TypeError(
          "Bulk default-only INSERT requires a target column"
        );
      }

      this.#text(" (");
      this.#identifier(column);
      this.#text(`) VALUES (DEFAULT)${", (DEFAULT)".repeat(count - 1)}`);
    }
  }

  #assignments(assignments: readonly WriteAssignment<Raw>[]) {
    this.#list(assignments, ({ column, value }) => {
      this.#identifier(column);
      this.#text(" = ");
      this.#expression(value);
    });
  }

  #update(statement: UpdateStatement<Raw>) {
    this.#text("UPDATE ");
    this.#qualifiedName(statement.table);

    if (statement.alias !== undefined) {
      this.#alias(statement.alias);
    }

    this.#text(" SET ");
    this.#assignments(statement.assignments);
    this.#predicate("WHERE", statement.where);
    this.#returning(statement);
  }

  #delete(statement: DeleteStatement<Raw>) {
    const { alias, table } = statement;
    const lowerAlias = alias !== undefined && this.#profile === "mariadb";

    this.#text("DELETE ");

    if (alias !== undefined && this.#dialect === "mysql" && !lowerAlias) {
      this.#identifier(alias);
      this.#text(" ");
    }

    this.#text("FROM ");
    this.#qualifiedName(table);

    if (alias !== undefined && !lowerAlias) {
      this.#alias(alias);
    }

    this.#withQualifier(
      lowerAlias ? { kind: "replace", from: alias, to: table.name } : undefined,
      () => {
        this.#predicate("WHERE", statement.where);
        this.#returning(statement);
      }
    );
  }

  #createTable(statement: Extract<Statement, { kind: "createTable" }>) {
    this.#text(
      statement.ifNotExists === true
        ? "CREATE TABLE IF NOT EXISTS "
        : "CREATE TABLE "
    );
    this.#qualifiedName(statement.table);
    this.#text(" (");
    this.#list(statement.columns, ({ name, type, notNull }) => {
      this.#identifier(name);
      this.#text(` ${type}`);

      if (notNull === true) {
        this.#text(" NOT NULL");
      }
    });
    this.#text(")");
  }
}

export const compile = (target: CompileTarget, statement: Statement) => {
  const tokens: SqlToken[] = [];

  const compiler = new Compiler<never>(target, (token) => {
    if (token.kind === "raw" || token.kind === "identifier") {
      throw new TypeError(`Unexpected token: ${token.kind}`);
    }

    tokens.push(token);
  });

  compiler.compile(statement);

  return renderTokens(tokens, compiler.dialect === "pg");
};

export const renderStatement = <Raw>(
  dialect: CompileTarget | undefined,
  query: Statement<Raw>,
  write: WriteToken<Raw>,
  applyNativeRead?: ApplyNativeRead<Raw>
) => {
  new Compiler(dialect, write, applyNativeRead).compile(query);
};
