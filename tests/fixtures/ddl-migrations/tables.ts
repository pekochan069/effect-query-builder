import { Schema } from "effect";

import { Table } from "../../../src/index.ts";

const suffix = crypto.randomUUID().replaceAll("-", "");

export const parents = Table.fromSchema(
  `eqb_ddl_parent_${suffix}`,
  Schema.Struct({ id: Schema.Int }),
  { primaryKey: "id" }
);

const entrySchema = Schema.Struct({
  id: Schema.Int,
  parentId: Schema.NullOr(Schema.Int),
  slug: Schema.String,
  title: Schema.String,
  obsolete: Schema.NullOr(Schema.String),
  published: Schema.Boolean,
});

const entryOptions = {
  primaryKey: "id",
  columns: {
    id: { autoIncrement: true },
    parentId: { name: "parent_id" },
    published: { default: "TRUE" },
    slug: { sqlType: "VARCHAR(40)" },
    title: { name: "entry_title" },
  },
  foreignKeys: [
    {
      columns: ["parentId"],
      onDelete: "SET NULL",
      onUpdate: "CASCADE",
      references: [parents.c.id],
    },
  ],
} as const;

export const entries = Table.fromSchema(
  `eqb_ddl_entry_${suffix}`,
  entrySchema,
  entryOptions
);

export const extendedEntries = Table.fromSchema(
  entries.identifier,
  Schema.Struct({ ...entrySchema.fields, state: Schema.String }),
  {
    ...entryOptions,
    columns: {
      ...entryOptions.columns,
      state: { default: "'draft'", sqlType: { mysql: "VARCHAR(12)" } },
    },
  }
);

export const slugIndex = {
  columns: [entries.c.slug],
  name: `eqb_ddl_slug_${suffix}`,
  unique: true,
} as const;

export const slugConstraint = {
  columns: [entries.c.slug],
  kind: "unique",
  name: `eqb_ddl_unique_${suffix}`,
} as const;

export const migrationHistory = Table.fromSchema(
  `eqb_ddl_history_${suffix}`,
  Schema.Struct({ migration_id: Schema.Int })
);
