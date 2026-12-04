import { PgTypes } from "@effect/sql-pg";
import { Result, Schema } from "effect";
import { Model } from "effect/schema";

const Int4 = Schema.Int.check(Schema.isInt32());

export const Pair = Schema.Struct({
  x: Schema.NullOr(Int4),
  y: Schema.NullOr(Int4),
});

export class PairEntry extends Model.Class<PairEntry>("PairEntry")({
  id: Schema.Int,
  point: Schema.NullOr(Pair),
}) {}

const fieldCount = 2;
const intBytes = 4;
const fieldHeaderBytes = 8;
const pairHeaderBytes = intBytes + fieldCount * fieldHeaderBytes;

const invalidPair = () =>
  Result.fail(new PgTypes.CodecError({ message: "Invalid int4 pair payload" }));

export const pairCodec: PgTypes.Codec<typeof Pair.Encoded> = {
  encode({ x, y }) {
    const values = [x, y];

    const bytes = new Uint8Array(
      pairHeaderBytes +
        values.filter((value) => value !== null).length * intBytes
    );

    const view = new DataView(bytes.buffer);
    view.setInt32(0, fieldCount);

    let offset = intBytes;

    for (const value of values) {
      view.setInt32(offset, PgTypes.OID.int4);
      view.setInt32(offset + intBytes, value === null ? -1 : intBytes);
      offset += fieldHeaderBytes;

      if (value !== null) {
        view.setInt32(offset, value);
        offset += intBytes;
      }
    }

    return Result.succeed(bytes);
  },

  decode(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    if (bytes.length < pairHeaderBytes || view.getInt32(0) !== fieldCount) {
      return invalidPair();
    }

    const values: (number | null)[] = [];
    let offset = intBytes;

    for (let index = 0; index < fieldCount; index += 1) {
      if (
        offset + fieldHeaderBytes > bytes.length ||
        view.getInt32(offset) !== PgTypes.OID.int4
      ) {
        return invalidPair();
      }

      const length = view.getInt32(offset + intBytes);
      offset += fieldHeaderBytes;

      if (length === -1) {
        values.push(null);
      } else if (length === intBytes && offset + length <= bytes.length) {
        values.push(view.getInt32(offset));
        offset += length;
      } else {
        return invalidPair();
      }
    }

    const [x, y] = values;

    return offset === bytes.length && x !== undefined && y !== undefined
      ? Result.succeed({ x, y })
      : invalidPair();
  },
};
