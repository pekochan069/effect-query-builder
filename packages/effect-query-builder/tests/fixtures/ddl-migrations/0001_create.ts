import { Effect } from "effect";

import { createIndex, createTable } from "../../../src/ddl.ts";
import { entries, parents, slugIndex } from "./tables.ts";

export default Effect.gen(function* createTables() {
  yield* createTable(parents, { ifNotExists: true });
  yield* createTable(entries, { ifNotExists: true });
  yield* createIndex(entries, slugIndex);
});
