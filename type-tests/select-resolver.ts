import {
  findByGroup,
  findById,
  from,
  inArray,
  Table,
} from "@pekochan069/effect-query-builder";
import { Schema } from "effect";
import type { Array, Cause, Effect, Types } from "effect";
import { SqlResolver } from "effect/sql";
import type { SqlClient, SqlError } from "effect/sql";

const OrderId = Schema.NumberFromString.pipe(Schema.brand("OrderId"));

const orders = Table.fromSchema(
  "orders",
  Schema.Struct({
    date: Schema.DateFromString,
    id: OrderId,
    customerId: Schema.Int,
  })
);

const lookup = SqlResolver.request(findById(orders, "id"));
const grouped = SqlResolver.request(findByGroup(orders, "customerId"));

const projected = from(orders).select({ date: orders.c.date, id: orders.c.id });

const loadProjection = SqlResolver.request(
  projected.toResolver({
    mode: "findById",
    request: OrderId,
    batch: (base, ids) => base.where(inArray(orders.c.id, ids)),
    resultId: (row) => row.id,
  })
);

const loadOrdered = SqlResolver.request(
  projected.toResolver({
    mode: "ordered",
    request: OrderId,
    batch: (base, ids) => base.where(inArray(orders.c.id, ids)),
  })
);

type Check<T extends true> = T;

export type Input = Check<
  Types.Equals<Parameters<typeof lookup>[0], typeof OrderId.Type>
>;

export type TableLookupResult = Check<
  Types.Equals<
    Effect.Success<ReturnType<typeof lookup>>,
    typeof orders.select.Type
  >
>;

export type GroupedLookupResult = Check<
  Types.Equals<
    Effect.Success<ReturnType<typeof grouped>>,
    Array.NonEmptyArray<typeof orders.select.Type>
  >
>;

export type ProjectedResolverResult = Check<
  Types.Equals<
    Effect.Success<ReturnType<typeof loadProjection>>,
    { readonly date: Date; readonly id: typeof OrderId.Type }
  >
>;

export type ProjectedResolverServices = Check<
  Types.Equals<
    Effect.Services<ReturnType<typeof loadProjection>>,
    SqlClient.SqlClient
  >
>;

export type LookupError = Check<
  Types.Equals<
    Effect.Error<ReturnType<typeof lookup>>,
    Cause.NoSuchElementError | Schema.SchemaError | SqlError.SqlError
  >
>;

export type OrderedError = Check<
  Types.Equals<
    Effect.Error<ReturnType<typeof loadOrdered>>,
    Schema.SchemaError | SqlError.SqlError | SqlError.ResultLengthMismatch
  >
>;

export const rejectsWrongKeys = () => {
  // @ts-expect-error The lookup input must carry the OrderId brand.
  lookup(1);
  // @ts-expect-error Table lookups only accept keys of the selected table.
  findByGroup(orders, "missing");
  projected.toResolver({
    // @ts-expect-error Match results by a decoded ID, not the encoded SQL string.
    mode: "findById",
    request: OrderId,
    batch: (base, ids) => base.where(inArray(orders.c.id, ids)),
    resultId: (row) => String(row.id),
  });
};
