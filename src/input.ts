import type { JSONObject, JSONValue, SharedV4Warning } from "@ai-sdk/provider";

import type { InputProperty, InputSchema } from "./leap-client";

// Turns the AI SDK's call options into a Leap model's input, by the model's
// own schema: Leap refuses a field a model does not take, so every option
// lands only where the schema has room for it, and the rest becomes a
// warning instead of a 400.

/** A request input being built, with the warnings for what did not fit. */
export type Draft = {
  input: JSONObject;
  warnings: SharedV4Warning[];
};

const choicesOf = (property: InputProperty): (string | number)[] =>
  property.enum ?? property.oneOf?.map((option) => option.const) ?? [];

/** Whether a property takes files the AI SDK sends, and of which kind. */
export function fileKindOf(
  property: InputProperty,
): "image" | "video" | "audio" | undefined {
  const pattern = property.pattern ?? property.items?.pattern ?? "";

  if (!pattern.includes("file_")) return undefined;

  const widget = property["x-leap-ui"]?.widget;

  // The AI SDK has no 3D file to send.
  if (widget === "3d") return undefined;

  return widget === "video" || widget === "audio" ? widget : "image";
}

/** Sets a value when the schema has the field and, for a choice, the value is one of its choices. */
export function offer(
  draft: Draft,
  schema: InputSchema,
  field: string,
  value: string | number | boolean | undefined,
  feature: string,
): void {
  if (value === undefined) return;

  const property = schema.properties?.[field];

  if (!property) {
    draft.warnings.push({
      type: "unsupported",
      feature,
      details: `This model takes no ${field}.`,
    });

    return;
  }

  const choices = choicesOf(property);

  // A number the schema lists as text, such as a duration of "5".
  const fitted: JSONValue | undefined =
    choices.length === 0
      ? value
      : (choices.find((choice) => choice === value) ??
        choices.find((choice) => String(choice) === String(value)));

  if (fitted === undefined) {
    draft.warnings.push({
      type: "unsupported",
      feature,
      details: `This model's ${field} is one of ${choices.join(", ")}.`,
    });

    return;
  }

  draft.input[field] = fitted;
}

/** The model's file inputs of one kind, in the order its form lists them. */
export function fileFields(
  schema: InputSchema,
  kind: "image" | "video" | "audio",
): { name: string; list: boolean; maxItems?: number }[] {
  return Object.entries(schema.properties ?? {})
    .filter(([, property]) => fileKindOf(property) === kind)
    .map(([name, property]) => ({
      name,
      list: property.type === "array",
      ...(property.maxItems !== undefined && { maxItems: property.maxItems }),
    }));
}

/**
 * Puts uploaded files where the model takes them: a list field takes them
 * all (up to its limit), else one field each, in the schema's order.
 */
export function placeFiles(
  draft: Draft,
  schema: InputSchema,
  kind: "image" | "video" | "audio",
  ids: readonly string[],
  feature: string,
): void {
  if (ids.length === 0) return;

  const fields = fileFields(schema, kind).filter(
    (field) => !(field.name in draft.input),
  );

  const list = fields.find((field) => field.list);

  if (list) {
    const kept = ids.slice(0, list.maxItems ?? ids.length);

    draft.input[list.name] = kept;

    if (kept.length < ids.length) {
      draft.warnings.push({
        type: "unsupported",
        feature,
        details: `This model's ${list.name} takes at most ${list.maxItems}; the rest were left out.`,
      });
    }

    return;
  }

  ids.forEach((id, index) => {
    const field = fields[index];

    if (field) draft.input[field.name] = id;
  });

  if (ids.length > fields.length) {
    draft.warnings.push({
      type: "unsupported",
      feature,
      details:
        fields.length === 0
          ? `This model takes no ${kind} input here.`
          : `This model takes ${fields.length} ${kind} input${fields.length === 1 ? "" : "s"}; the rest were left out.`,
    });
  }
}

/** Puts one uploaded image in the first of `names` the model has; false when it has none. */
export function placeFrame(
  draft: Draft,
  schema: InputSchema,
  names: readonly string[],
  id: string,
): boolean {
  const name = names.find(
    (candidate) =>
      schema.properties?.[candidate] !== undefined &&
      !(candidate in draft.input),
  );

  if (name) draft.input[name] = id;

  return name !== undefined;
}

/** `1920x1080` as the model's resolution choice: `1080p`, by the short side. */
export function resolutionChoice(
  schema: InputSchema,
  size: `${number}x${number}`,
): string | undefined {
  const [width = 0, height = 0] = size.split("x").map(Number);
  const short = Math.min(width, height);
  const property = schema.properties?.["resolution"];

  return property
    ? choicesOf(property)
        .map(String)
        .find(
          (choice) =>
            choice.toLowerCase() === `${short}p` ||
            (short >= 2160 && choice.toLowerCase() === "4k"),
        )
    : undefined;
}
