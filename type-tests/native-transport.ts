import {
  alias,
  defineSqlType,
  deleteFrom,
  from,
  insertInto,
  Table,
  update,
} from "@pekochan069/effect-query-builder";
import type * as mysql from "@pekochan069/effect-query-builder/mysql";
import { Schema } from "effect";
import type { Types } from "effect";
import type { Statement } from "effect/sql";

const pg = defineSqlType({ pg: { name: "inet" } });

const hosts = Table.fromSchema(
  "hosts",
  Schema.Struct({ address: Schema.String, id: Schema.Int }),
  { columns: { address: { nativeType: pg, sqlType: { sqlite: "TEXT" } } } }
);

const inserted = insertInto(hosts).values({ address: "::1", id: 1 });
const copied = insertInto(hosts).fromSelect(from(hosts));

const upserted = inserted
  .onConflictDoUpdate("id", { address: "::1" })
  .returning();

const updated = update(hosts).set({ address: "::2" });
const deleted = deleteFrom(alias(hosts, "h"));

const read = (column: Statement.Fragment) => column;

const checked = Table.fromSchema(
  "checked",
  Schema.Struct({ address: Schema.String, code: Schema.Int, id: Schema.Int }),
  {
    columns: {
      address: {
        nativeType: defineSqlType({ pg: { name: "inet", read } }),
        sqlType: { mysql: "TEXT", sqlite: "TEXT" },
      },
      code: {
        nativeType: defineSqlType({ sqlite: { name: "INTEGER" } }),
        sqlType: { mysql: "INT", pg: "INTEGER" },
      },
    },
  }
);

const readAll = from(checked);
const projected = readAll.select({ address: checked.c.address });
const derived = from(alias(readAll.as("read_all"), "derived"));
const neutral = readAll.select({ id: checked.c.id });

type Check<T extends true> = T;

export type NativeTransportChecks = [
  Check<Types.Equals<Parameters<typeof inserted.compile>[0], "pg" | "sqlite">>,
  Check<Types.Equals<Parameters<typeof copied.compile>[0], "pg" | "sqlite">>,
  Check<Types.Equals<Parameters<typeof upserted.compile>[0], "pg" | "sqlite">>,
  Check<Types.Equals<Parameters<typeof updated.compile>[0], "pg" | "sqlite">>,
  Check<Types.Equals<Parameters<typeof deleted.compile>[0], "pg" | "sqlite">>,
  Check<
    Types.Equals<Parameters<typeof mysql.insertInto<typeof hosts>>[0], never>
  >,
  Check<Types.Equals<Parameters<typeof mysql.update<typeof hosts>>[0], never>>,
  Check<
    Types.Equals<Parameters<typeof mysql.deleteFrom<typeof hosts>>[0], never>
  >,
  Check<Types.Equals<Parameters<typeof readAll.toFragment>["length"], 1>>,
  Check<Types.Equals<Parameters<typeof projected.toFragment>["length"], 1>>,
  Check<Types.Equals<Parameters<typeof derived.toFragment>["length"], 1>>,
  Check<Types.Equals<Parameters<typeof neutral.toFragment>["length"], 0 | 1>>,
];
