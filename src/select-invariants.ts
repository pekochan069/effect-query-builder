//@ option string-semantics javascript-utf16
//@ option dafny-library local

export const containsSourceName = (names: readonly string[], name: string) => {
  //@ verify
  //@ contract A source name is taken when a name in scope has the same lowercase spelling.
  //@ ensures \result === exists(index: int, 0 <= index && index < names.length && names[index].toLowerCase() === name.toLowerCase())
  const folded = name.toLowerCase();

  return names.some((candidate) => candidate.toLowerCase() === folded);
};

interface JoinNullability {
  readonly left: boolean;
  readonly right: boolean;
}

export const outerJoinNullability = (kind: string) => {
  //@ verify
  //@ contract Each outer join can null-extend exactly the input sides it does not require to match.
  //@ ensures (kind === "right" || kind === "full") === \result.left && (kind === "left" || kind === "full") === \result.right
  const nullability: JoinNullability = {
    left: kind === "right" || kind === "full",
    right: kind === "left" || kind === "full",
  };

  return nullability;
};

//@ verify
//@ contract A SELECT is compound when it has at least one set operand.
//@ ensures \result === (1 <= operandCount)
export const isCompoundSelect = (operandCount: number) => operandCount > 0;

interface ProjectionLayoutSlot {
  readonly role: string;
  readonly path: readonly string[];
  readonly markers: readonly string[];
}

const sameLayoutValues = (
  left: readonly string[],
  right: readonly string[]
) => {
  //@ verify
  //@ contract The layout values match position by position and have the same arity.
  //@ ensures \result === (left.length === right.length && forall(index: int, 0 <= index && index < left.length ==> left[index] === right[index]))
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    //@ invariant left.length === right.length && 0 <= index && index <= left.length
    //@ invariant forall(previous: int, 0 <= previous && previous < index ==> left[previous] === right[previous])
    if (left[index] !== right[index]) {
      return false;
    }
  }

  return true;
};

export const sameProjectionLayout = (
  left: readonly ProjectionLayoutSlot[],
  right: readonly ProjectionLayoutSlot[]
) => {
  //@ verify
  //@ contract Set operands align only if their SQL columns have the same ordered roles, paths and marker positions.
  //@ ensures \result === (left.length === right.length && forall(index: int, 0 <= index && index < left.length ==> left[index].role === right[index].role && left[index].path === right[index].path && left[index].markers === right[index].markers))
  if (left.length !== right.length) {
    return false;
  }

  for (let index = 0; index < left.length; index += 1) {
    //@ invariant left.length === right.length && 0 <= index && index <= left.length
    //@ invariant forall(previous: int, 0 <= previous && previous < index ==> left[previous].role === right[previous].role && left[previous].path === right[previous].path && left[previous].markers === right[previous].markers)
    const a = left[index];
    const b = right[index];

    if (
      a === undefined ||
      b === undefined ||
      a.role !== b.role ||
      !sameLayoutValues(a.path, b.path) ||
      !sameLayoutValues(a.markers, b.markers)
    ) {
      return false;
    }
  }

  return true;
};

interface SetProjectionEncoding {
  readonly encoding?: string;
  readonly booleanCodec?: string;
}

export const areSetEncodingsCompatible = (
  left: SetProjectionEncoding,
  right: SetProjectionEncoding
) => {
  //@ verify
  //@ contract Matching encodings and unknown encodings align. Different known encodings align only when a predicate meets a boolean or a bit.
  //@ ensures \result === (left.encoding === undefined || right.encoding === undefined || left.encoding === right.encoding || (left.booleanCodec === "predicate" && (right.encoding === "boolean" || right.booleanCodec === "bit")) || (right.booleanCodec === "predicate" && (left.encoding === "boolean" || left.booleanCodec === "bit")))
  if (
    left.encoding === undefined ||
    right.encoding === undefined ||
    left.encoding === right.encoding
  ) {
    return true;
  }

  return (
    (left.booleanCodec === "predicate" &&
      (right.encoding === "boolean" || right.booleanCodec === "bit")) ||
    (right.booleanCodec === "predicate" &&
      (left.encoding === "boolean" || left.booleanCodec === "bit"))
  );
};

interface ColumnTable {
  readonly schema?: string;
}

interface ScopedColumn {
  readonly name: string;
  readonly table: ColumnTable;
}

//@ verify
//@ contract A resolved column in scope has the same physical name and schema as its reference.
//@ ensures \result === (resolved.name === reference.name && resolved.table.schema === reference.table.schema)
export const sameScopedColumn = (
  resolved: ScopedColumn,
  reference: ScopedColumn
) =>
  resolved.name === reference.name &&
  resolved.table.schema === reference.table.schema;
