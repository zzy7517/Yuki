import { Refusal } from "../wire";

type Schema = Readonly<Record<string, unknown>>;
type Validator = (output: unknown) => boolean;

function object(value: unknown): value is Schema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(reason: string): never {
  throw new Refusal("invalid_schema", reason);
}

/**
 * Keep the input language deliberately small. Native adapters accept arbitrary
 * schema objects and some return only text. Check both ends here without
 * running code, resolving references, or compiling user-supplied patterns.
 */
function validate(node: unknown, depth = 0): Validator {
  if (depth > 12 || !object(node)) {
    invalid("Expected a schema object, at most 12 levels deep");
  }
  const type = node.type;
  const keys =
    type === "object"
      ? ["properties", "required", "additionalProperties"]
      : type === "array"
        ? ["items"]
        : [];
  for (const key of Object.keys(node)) {
    if (key !== "type" && key !== "description" && !keys.includes(key)) {
      invalid("Unsupported schema keyword: " + key);
    }
  }
  if (node.description !== undefined && typeof node.description !== "string") {
    invalid("A schema description must be text");
  }
  switch (type) {
    case "object": {
      const properties = node.properties;
      const required = node.required === undefined ? [] : node.required;
      if (
        !object(properties) ||
        !Array.isArray(required) ||
        required.some(
          (key) => typeof key !== "string" || !Object.hasOwn(properties, key),
        ) ||
        new Set(required).size !== required.length ||
        (node.additionalProperties !== undefined &&
          typeof node.additionalProperties !== "boolean")
      ) {
        invalid(
          "Check the schema properties, required list and additionalProperties flag",
        );
      }
      const fields = new Map(
        Object.entries(properties).map(
          ([key, child]) => [key, validate(child, depth + 1)] as const,
        ),
      );
      return (value) =>
        object(value) &&
        required.every((key) => Object.hasOwn(value, key)) &&
        Object.entries(value).every(
          ([key, item]) =>
            fields.get(key)?.(item) ?? node.additionalProperties !== false,
        );
    }
    case "array": {
      const item = validate(node.items, depth + 1);
      return (value) => Array.isArray(value) && value.every(item);
    }
    case "string":
      return (value) => typeof value === "string";
    case "boolean":
      return (value) => typeof value === "boolean";
    case "number":
      return Number.isFinite;
    case "integer":
      return Number.isInteger;
    case "null":
      return (value) => value === null;
    default:
      invalid("Specify a supported JSON type for every field");
  }
}

export function structuredRequest(source: string): {
  schema: Readonly<Record<string, unknown>>;
  result(native: unknown, text?: string): string;
} {
  if (Buffer.byteLength(source, "utf8") > 16_384) {
    invalid("Schema exceeds 16 KiB");
  }
  let schema: unknown;
  try {
    schema = JSON.parse(source);
  } catch {
    invalid("Schema must be valid JSON");
  }
  if (!object(schema) || schema.type !== "object") {
    invalid("The root schema must have type object");
  }
  const matches = validate(schema);
  return {
    schema,
    result(native: unknown, text?: string): string {
      let value = native;
      // Only Codex documents a text-only response. A missing Claude
      // structuredOutput, or an explicit null, must never use a text fallback.
      if (value === undefined && text !== undefined) {
        try {
          value = JSON.parse(text);
        } catch {
          throw new Refusal(
            "invalid_output",
            "The model did not return valid JSON",
          );
        }
      }
      if (!matches(value)) {
        throw new Refusal(
          "invalid_output",
          "The model did not return the requested JSON structure",
        );
      }
      return JSON.stringify(value, null, 2);
    },
  };
}
