//@ option string-semantics javascript-utf16
//@ option dafny-library local

export type SqlToken =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "bind"; readonly value: unknown };

export interface RenderedTokens {
  readonly sql: string;
  readonly params: readonly unknown[];
}

//@ verify
//@ contract Distinct projection positions produce distinct internal SQL aliases.
//@ requires 0 <= index && index <= 9007199254740991
//@ ensures forall(other: int, 0 <= other && other <= 9007199254740991 && other !== index ==> \result !== projectionAlias(other))
export const projectionAlias = (index: number) => `__eqb_${index}`;

//@ verify
//@ contract CAST renders its operand before its target, with delimiters in SQL syntax order.
//@ ensures \result === ["CAST(", "operand", " AS ", "target", ")"]
export const castLayout = () => ["CAST(", "operand", " AS ", "target", ")"];

export const renderTokens = (
  tokens: readonly SqlToken[],
  numbered: boolean
) => {
  //@ verify
  //@ contract Each bind token emits one placeholder and contributes its value in token order.
  //@ ensures \result.params.length <= tokens.length
  const params: unknown[] = [];
  let sql = "";

  for (const token of tokens) {
    if (token.kind === "bind") {
      params.push(token.value);
      sql += numbered ? `$${params.length}` : "?";
    } else {
      sql += token.text;
    }
  }

  const rendered: RenderedTokens = { sql, params };

  return rendered;
};

export const quoteWithDoubledDelimiter = (value: string, delimiter: string) => {
  //@ verify
  //@ contract The delimiter surrounds the value, preserving each code unit and doubling exactly the delimiter.
  //@ requires delimiter.length === 1
  //@ ensures \result.startsWith(delimiter) && \result.endsWith(delimiter)
  //@ ensures value.length + 2 <= \result.length && \result.length <= value.length * 2 + 2
  let escaped = delimiter;

  for (let index = 0; index < value.length; index += 1) {
    const character = value.slice(index, index + 1);
    escaped += character === delimiter ? delimiter + delimiter : character;
  }

  return escaped + delimiter;
};

export const supportsClause = (dialect: string, clause: string) => {
  //@ verify
  //@ contract A clause is supported exactly by the corresponding dialect profiles.
  //@ ensures \result === ((dialect === "pg" || dialect === "sqlite" || (dialect === "mariadb" && (clause === "insertReturning" || clause === "deleteReturning"))) && (clause === "fullJoin" || clause === "insertReturning" || clause === "updateReturning" || clause === "deleteReturning"))
  if (clause === "insertReturning" || clause === "deleteReturning") {
    return dialect === "pg" || dialect === "sqlite" || dialect === "mariadb";
  }

  if (clause === "fullJoin" || clause === "updateReturning") {
    return dialect === "pg" || dialect === "sqlite";
  }

  return false;
};

//@ verify
//@ contract Valid SQL identifiers contain at least one code unit and contain no NUL.
//@ ensures \result === (name !== "" && !name.includes("\0"))
export const isValidSqlIdentifier = (name: string) =>
  name.length > 0 && !name.includes("\0");

export const stringLiteralStyle = (dialect: string, value: string) => {
  //@ verify
  //@ contract Select a literal form that can carry the input for the selected dialect.
  //@ ensures (\result === "mysqlHex") === (dialect === "mysql" && (value.includes("\\") || value.includes("\0") || value.includes(String.fromCharCode(26))))
  //@ ensures (\result === "unsupportedNul") === (dialect !== "mysql" && value.includes("\0"))
  //@ ensures (\result === "postgresEscape") === (dialect === "pg" && !value.includes("\0") && value.includes("\\"))
  //@ ensures (\result === "quoted") === (!value.includes("\0") && (dialect !== "mysql" || !value.includes(String.fromCharCode(26))) && ((dialect !== "mysql" && dialect !== "pg") || !value.includes("\\")))
  const hasBackslash = value.includes("\\");
  const hasNul = value.includes("\0");

  if (dialect === "mysql") {
    if (hasBackslash || hasNul || value.includes("\u001A")) {
      return "mysqlHex";
    }
  } else if (hasNul) {
    return "unsupportedNul";
  }

  return dialect === "pg" && hasBackslash ? "postgresEscape" : "quoted";
};

export const emptyMembershipPredicate = (count: number, negate: boolean) => {
  //@ verify
  //@ contract An empty IN list is false and an empty NOT IN list is true. Nonempty lists need a normal predicate.
  //@ requires 0 <= count
  //@ ensures (\result === "(1 = 0)") === (count === 0 && !negate)
  //@ ensures (\result === "(1 = 1)") === (count === 0 && negate)
  //@ ensures (\result === "") === (count > 0)
  if (count !== 0) {
    return "";
  }

  return negate ? "(1 = 1)" : "(1 = 0)";
};

//@ verify
//@ contract Dialect-specific syntax requires a nonportable profile and a dialect in the allowed list.
//@ ensures \result === (!portable && exists(index: int, 0 <= index && index < allowedDialects.length && allowedDialects[index] === dialect))
export const allowsDialectSpecificSyntax = (
  dialect: string,
  portable: boolean,
  allowedDialects: readonly string[]
) => !portable && allowedDialects.includes(dialect);

//@ verify
//@ contract First-row reads set an absent limit to one and cap safe integers above one, preserving zero and leaving invalid limits for validation.
//@ ensures limit === undefined ==> \result === 1
//@ ensures limit !== undefined && safe && limit > 1 ==> \result === 1
//@ ensures limit !== undefined && (!safe || limit <= 1) ==> \result === limit
export const normalizeFirstRowLimit = (
  limit: number | undefined,
  safe: boolean
) => (limit === undefined || (safe && limit > 1) ? 1 : limit);

type OffsetDialect = "pg" | "sqlite" | "mysql" | "portable";

export const offsetOnlyLimit = (dialect: OffsetDialect) => {
  //@ verify
  //@ contract Offset-only queries render the corresponding SQL limit sentinel for the selected dialect.
  //@ ensures dialect === "pg" ==> \result === ""
  //@ ensures dialect === "sqlite" ==> \result === " LIMIT -1"
  //@ ensures dialect === "mysql" ==> \result === " LIMIT 18446744073709551615"
  //@ ensures dialect === "portable" ==> \result === " LIMIT 9223372036854775807"
  if (dialect === "sqlite") {
    return " LIMIT -1";
  }

  if (dialect === "mysql") {
    return " LIMIT 18446744073709551615";
  }

  if (dialect === "portable") {
    return " LIMIT 9223372036854775807";
  }

  return "";
};

//@ verify
//@ contract PostgreSQL row locks require a SELECT with no DISTINCT, GROUP BY or HAVING.
//@ ensures \result === !(distinct || grouped || having)
export const allowsPgRowLock = (
  distinct: boolean,
  grouped: boolean,
  having: boolean
) => !distinct && !grouped && !having;

//@ verify
//@ contract The empty conjunction is true and the empty disjunction is false.
//@ ensures operator === "AND" ==> \result
//@ ensures operator === "OR" ==> !\result
export const emptyLogicalIdentity = (operator: "AND" | "OR") =>
  operator === "AND";

//@ verify
//@ contract SELECT row locks render the chosen SQL mode.
//@ ensures mode === "update" ==> \result === "FOR UPDATE"
//@ ensures mode === "share" ==> \result === "FOR SHARE"
export const rowLockMode = (mode: "update" | "share") =>
  mode === "update" ? "FOR UPDATE" : "FOR SHARE";

export const rowLockWait = (wait: "nowait" | "skipLocked" | undefined) => {
  //@ verify
  //@ contract A waiting row lock needs no suffix. Nonblocking locks use the selected SQL policy.
  //@ ensures wait === undefined ==> \result === ""
  //@ ensures wait === "nowait" ==> \result === " NOWAIT"
  //@ ensures wait === "skipLocked" ==> \result === " SKIP LOCKED"
  if (wait === undefined) {
    return "";
  }

  return wait === "nowait" ? " NOWAIT" : " SKIP LOCKED";
};
