//@ option string-semantics javascript-utf16
//@ option dafny-library local

interface ProjectionAlias {
  readonly alias?: string;
}

interface ProjectionColumn {
  readonly slot: {
    readonly path: readonly string[];
  };
}

//@ verify
//@ contract INSERT SELECT can use the source directly exactly when its projected aliases already match the insert columns in order.
//@ ensures \result === (projections.length === aliases.length && forall(index: int, 0 <= index && index < projections.length ==> projections[index].alias === aliases[index]))
export const matchesInsertAliases = (
  projections: readonly ProjectionAlias[],
  aliases: readonly string[]
) =>
  projections.length === aliases.length &&
  projections.every((projection, index) => projection.alias === aliases[index]);

//@ verify
//@ contract INSERT SELECT requires at least one named projection, the same number of projections as selection keys, and no nested projection path.
//@ requires 0 <= keyCount && 0 <= selectionCount
//@ ensures \result === (0 < keyCount && keyCount === selectionCount && forall(index: int, 0 <= index && index < columns.length ==> columns[index].slot.path.length <= 1))
export const hasNamedScalarProjection = (
  keyCount: number,
  selectionCount: number,
  columns: readonly ProjectionColumn[]
) =>
  keyCount !== 0 &&
  keyCount === selectionCount &&
  !columns.some((column) => column.slot.path.length > 1);

export const hasDistinctWriteColumns = (columns: readonly string[]) => {
  //@ verify
  //@ contract A write column sequence has distinct names exactly when no two positions hold the same name.
  //@ ensures \result === forall(right: int, 0 <= right && right < columns.length ==> forall(left: int, 0 <= left && left < right ==> columns[left] !== columns[right]))
  const seen = new Set<string>();

  for (const column of columns) {
    if (seen.has(column)) {
      return false;
    }

    seen.add(column);
  }

  return true;
};

//@ verify
//@ contract A whole-row write check requires all values to go through the row encoder.
//@ ensures \result === (hasWholeRowCheck ==> willEncodeWholeRow)
export const preservesWriteChecks = (
  hasWholeRowCheck: boolean,
  willEncodeWholeRow: boolean
) => !hasWholeRowCheck || willEncodeWholeRow;

//@ verify
//@ contract Portable writes accept the client dialect, and a scoped write accepts only its declared dialect.
//@ ensures \result === (locked === undefined || dialect === locked)
export const matchesWriteDialect = (
  dialect: string,
  locked: string | undefined
) => locked === undefined || dialect === locked;

//@ verify
//@ contract MariaDB rendering requires an explicit opt-in on MySQL.
//@ ensures \result === (dialect === "mysql" && optIn)
export const useMariaDbRendering = (dialect: string, optIn: boolean) =>
  optIn && dialect === "mysql";

export const selectWrittenColumns = (
  tableColumns: readonly string[],
  writtenColumns: Set<string>
) => {
  //@ verify
  //@ contract Bulk INSERT lists each written column in the table's order.
  //@ ensures \result.length <= tableColumns.length
  //@ ensures forall(index: int, 0 <= index && index < \result.length ==> writtenColumns.has(\result[index]))
  const columns: string[] = [];

  for (const name of tableColumns) {
    if (writtenColumns.has(name)) {
      columns.push(name);
    }
  }

  return columns;
};

//@ verify
//@ contract A nullable SELECT output can only be inserted into a nullable column.
//@ ensures \result === (sourceNullable ==> targetNullable)
export const acceptsInsertNullability = (
  sourceNullable: boolean,
  targetNullable: boolean
) => !sourceNullable || targetNullable;
