//@ option string-semantics javascript-utf16
//@ option dafny-library local

export const renderDefaultClause = (expression: string) => {
  //@ verify
  //@ contract Blank expressions produce no DEFAULT clause. Nonblank expressions appear verbatim.
  //@ ensures (\result === "") === (expression.trim() === "")
  //@ ensures \result === "" || \result === " DEFAULT " + expression
  if (expression.trim() === "") {
    return "";
  }

  return ` DEFAULT ${expression}`;
};

//@ verify
//@ contract The primary key consists of exactly one column and contains this column.
//@ ensures \result === (key.length === 1 && exists(index: int, 0 <= index && index < key.length && key[index] === columnKey))
export const isSolePrimaryKey = (key: readonly string[], columnKey: string) =>
  key.length === 1 && key[0] === columnKey;
