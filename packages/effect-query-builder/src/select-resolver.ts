import { Schema } from "effect";
import type { Array as Arr, Cause, Effect, RequestResolver } from "effect";
import { SqlResolver } from "effect/sql";
import type { SqlError } from "effect/sql";

interface BatchQuery<Query, Request extends Schema.Constraint, Row, E, R> {
  readonly request: Request;
  readonly batch: (
    base: Query,
    encoded: Arr.NonEmptyReadonlyArray<NoInfer<Request["Encoded"]>>
  ) => Effect.Effect<readonly Row[], E, R>;
}

type FindByIdOptions<
  Query,
  Request extends Schema.Constraint,
  Row,
  E,
  R,
> = BatchQuery<Query, Request, Row, E, R> & {
  readonly mode: "findById";
  readonly resultId: (row: Row) => NoInfer<Request["Type"]>;
};

type GroupedOptions<
  Query,
  Request extends Schema.Constraint,
  Row,
  E,
  R,
  Key,
> = BatchQuery<Query, Request, Row, E, R> & {
  readonly mode: "grouped";
  readonly requestGroupKey: (request: NoInfer<Request["Type"]>) => Key;
  readonly resultGroupKey: (row: Row) => NoInfer<Key>;
};

type OrderedOptions<
  Query,
  Request extends Schema.Constraint,
  Row,
  E,
  R,
> = BatchQuery<Query, Request, Row, E, R> & {
  readonly mode: "ordered";
};

export type ResolverOptions<
  Query,
  Request extends Schema.Constraint,
  Row,
  E,
  R,
  Key,
> =
  | FindByIdOptions<Query, Request, Row, E, R>
  | GroupedOptions<Query, Request, Row, E, R, Key>
  | OrderedOptions<Query, Request, Row, E, R>;

export type QueryResolver<
  Request extends Schema.Constraint,
  Row,
  E,
  R,
> = RequestResolver.RequestResolver<
  SqlResolver.SqlRequest<
    Request["Type"],
    Row,
    E | Schema.SchemaError,
    Request["EncodingServices"] | R
  >
>;

export interface ToResolver<Query, Row> {
  <Request extends Schema.Constraint, E, R>(
    options: FindByIdOptions<Query, Request, Row, E, R>
  ): QueryResolver<Request, Row, E | Cause.NoSuchElementError, R>;
  <Request extends Schema.Constraint, E, R, Key>(
    options: GroupedOptions<Query, Request, Row, E, R, Key>
  ): QueryResolver<
    Request,
    Arr.NonEmptyArray<Row>,
    E | Cause.NoSuchElementError,
    R
  >;
  <Request extends Schema.Constraint, E, R>(
    options: OrderedOptions<Query, Request, Row, E, R>
  ): QueryResolver<Request, Row, E | SqlError.ResultLengthMismatch, R>;
}

export const makeSelectResolver = <
  Query,
  Request extends Schema.Constraint,
  Row,
  E,
  R,
  Key,
>(
  query: Query,
  options: ResolverOptions<Query, Request, Row, E, R, Key>
) => {
  const { batch, request } = options;

  const execute = (values: Arr.NonEmptyArray<Request["Encoded"]>) =>
    batch(query, values);

  const decodedRow = Schema.Unknown;

  switch (options.mode) {
    case "findById": {
      return SqlResolver.findById({
        Id: request,
        Result: decodedRow,
        ResultId: (_value, row) => options.resultId(row),
        execute,
      });
    }

    case "grouped": {
      return SqlResolver.grouped({
        Request: request,
        RequestGroupKey: options.requestGroupKey,
        Result: decodedRow,
        ResultGroupKey: (_value, row) => options.resultGroupKey(row),
        execute,
      });
    }

    case "ordered": {
      return SqlResolver.ordered({
        Request: request,
        Result: decodedRow,
        execute,
      });
    }

    default: {
      const unsupported: never = options;

      throw new TypeError(
        `Unsupported resolver options: ${String(unsupported)}`
      );
    }
  }
};
