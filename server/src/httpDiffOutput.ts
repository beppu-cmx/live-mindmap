import { Effect, Schema } from "effect";
import { DiffOperations, PlainDiffOperations } from "./core/index.ts";

const HttpOps = DiffOperations.fields.ops.schema.value.mapMembers(([add, update, ...rest]) => [
  add.mapFields((fields) => ({
    ...fields,
    assignee: Schema.NullOr(Schema.requiredKey(fields.assignee)),
    assigneeSpeaker: Schema.NullOr(Schema.requiredKey(fields.assigneeSpeaker)),
    criteria: Schema.NullOr(Schema.requiredKey(fields.criteria)).annotate({ description: "関係する軸。null は指定なし" }),
    due: Schema.NullOr(Schema.requiredKey(fields.due)),
    digression: Schema.NullOr(Schema.requiredKey(fields.digression)).annotate({ description: "議題の脱線。null は指定なし" }),
  })),
  update.mapFields((fields) => ({
    ...fields,
    text: Schema.NullOr(Schema.requiredKey(fields.text)),
    planStatus: Schema.NullOr(Schema.requiredKey(fields.planStatus)),
    criteria: Schema.NullOr(Schema.requiredKey(fields.criteria)).annotate({ description: "関係する軸。null は既存の関係づけを保持、[] は解除" }),
    assignee: Schema.NullOr(Schema.requiredKey(fields.assignee)),
    assigneeSpeaker: Schema.NullOr(Schema.requiredKey(fields.assigneeSpeaker)),
    digression: Schema.NullOr(Schema.requiredKey(fields.digression)).annotate({ description: "議題の脱線。null は保持、false は解除" }),
  })),
  ...rest,
] as const);

const dropCriteria = <Fields extends { readonly criteria: unknown }>({ criteria: _criteria, ...fields }: Fields) => fields;

const HttpPlainOps = HttpOps.mapMembers(([add, update, ...rest]) => [
  add.mapFields(dropCriteria),
  update.mapFields(dropCriteria),
  ...rest,
]);

const httpDiffOutputOf = <Ops extends Schema.Top>(ops: Ops) => Schema.Struct({
  ops: Schema.Array(ops),
  names: Schema.NullOr(Schema.requiredKey(DiffOperations.fields.names)),
}).annotate({ description: "任意属性は省略する代わりに null を返す。update の null 属性は既存値を保持する" });

const HttpDiffOutput = httpDiffOutputOf(HttpOps);
const HttpPlainDiffOutput = httpDiffOutputOf(HttpPlainOps);

export const HTTP_DIFF_OUTPUT_SCHEMA = Schema.toJsonSchemaDocument(HttpDiffOutput, { onExcessProperty: "error" }).schema;
export const HTTP_PLAIN_DIFF_OUTPUT_SCHEMA = Schema.toJsonSchemaDocument(HttpPlainDiffOutput, { onExcessProperty: "error" }).schema;

const stripNulls = ({ ops, names }: { readonly ops: ReadonlyArray<Record<string, unknown>>; readonly names: unknown }) => ({
  ops: ops.map((op) => Object.fromEntries(Object.entries(op).filter(([, value]) => value !== null))),
  ...(names === null ? {} : { names }),
});

export const decodeHttpDiffOutput = (text: string) => Schema.decodeEffect(Schema.fromJsonString(HttpDiffOutput), { onExcessProperty: "error" })(text).pipe(
  Effect.flatMap((decoded) => Schema.decodeUnknownEffect(DiffOperations, { onExcessProperty: "error" })(stripNulls(decoded))),
);

export const decodeHttpPlainDiffOutput = (text: string) => Schema.decodeEffect(Schema.fromJsonString(HttpPlainDiffOutput), { onExcessProperty: "error" })(text).pipe(
  Effect.flatMap((decoded) => Schema.decodeUnknownEffect(PlainDiffOperations, { onExcessProperty: "error" })(stripNulls(decoded))),
);

export const httpDiffFormat = (criteria?: ReadonlyArray<unknown>) =>
  criteria && criteria.length > 0
    ? { schema: HTTP_DIFF_OUTPUT_SCHEMA, decode: decodeHttpDiffOutput }
    : { schema: HTTP_PLAIN_DIFF_OUTPUT_SCHEMA, decode: decodeHttpPlainDiffOutput };
