import { defineSqlType, Table } from "@pekochan069/effect-query-builder";
import type { SqlTypeDeclaration } from "@pekochan069/effect-query-builder";
import { Schema } from "effect";
import type { Types } from "effect";
import * as Model from "effect/schema/Model";

class User extends Model.Class<User>("User")({
  id: Model.GeneratedByDb(Schema.Int),
  name: Schema.String,
  active: Model.BooleanSqlite,
}) {}

type Users = ReturnType<typeof Table.fromModel<"users", typeof User>>;

type Update = Parameters<Users["encodeUpdate"]>[0];

type AcceptsUpdate<Input extends Update> = Input;

export type EmptyUpdate = AcceptsUpdate<Record<string, never>>;

export type PartialUpdate = AcceptsUpdate<{ active: false }>;

// @ts-expect-error The update expects a decoded boolean.
export type NumericUpdate = AcceptsUpdate<{ active: 0 }>;

type Check<T extends true> = T;

type Insert = Parameters<Users["encodeInsert"]>[0];

export type AcceptsDecodedInsert = Check<
  { name: string; active: true } extends Insert ? true : false
>;

export type RejectsEncodedInsert = Check<
  { name: string; active: 1 } extends Insert ? false : true
>;

export type EncodesInsertBooleanAsSqliteBit = Check<
  Types.Equals<Users["insert"]["Encoded"]["active"], 0 | 1>
>;

export type EncodesUpdateBooleanAsOptionalSqliteBit = Check<
  Types.Equals<Users["update"]["Encoded"]["active"], 0 | 1 | undefined>
>;

export type OmitsGeneratedIdFromModelInsert = Check<
  Types.Equals<keyof Insert, "name" | "active">
>;

export type OmitsGeneratedIdFromModelUpdate = Check<
  Types.Equals<keyof Update, "name" | "active">
>;

const native = defineSqlType({
  pg: {
    name: ["app", "name"],
    bind: (value: string) => value,
    read: (column) => column,
  },
});

const nativeUser = Table.fromModel("users", User, {
  columns: { name: { nativeType: native } },
});

export const nativeTypeName: readonly ["app", "name"] =
  nativeUser.c.name.nativeType.pg.name;

export type PreservesNativeTypeBindingInput = Check<
  Types.Equals<
    Parameters<typeof nativeUser.c.name.nativeType.pg.bind>[0],
    string
  >
>;

const declaration = { pg: { name: "numeric", modifiers: [12, 2] } };
const frozen = defineSqlType(declaration);

export type FreezesPreboundNativeType = Check<
  Types.Equals<
    typeof frozen,
    {
      readonly pg: {
        readonly name: string;
        readonly modifiers: readonly number[];
      };
    }
  >
>;

declare const widenedDeclaration: SqlTypeDeclaration;
declare const condition: boolean;

export const reusableDeclaration: SqlTypeDeclaration =
  defineSqlType(widenedDeclaration);

export const optionalName = defineSqlType({
  pg: condition ? { name: "TEXT" } : undefined,
}).pg?.name;

export type RetainsAnOptionalNativeType = Check<
  Types.Equals<typeof optionalName, string | undefined>
>;
