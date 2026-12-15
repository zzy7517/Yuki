/**
 * What a plugin asks the user for: the `config` of `extensions["tech.0xfe.eta"]`.
 *
 * The schema is closed and small on purpose (it is not JSON Schema): every key it has can be
 * drawn as a form. The settings page and the host's plugin view share these types.
 */

/**
 * How far an agent may read a field: `none`, not at all; `read`, the value (a field that is not a
 * secret); `file`, a path to a 0600 file holding it; `value`, the plain value (both secrets). The
 * manifest declares the most it allows, and the user can only go lower.
 */
export type PluginAgentLevel = "none" | "read" | "file" | "value";

export type PluginValue = string | number | boolean | string[];

interface FieldBase {
  name: string;
  title: string;
  description: string;
  required: boolean;
  secret: boolean;
  /** The most an agent may do with it, as declared. */
  agent: PluginAgentLevel;
}

interface StringField extends FieldBase {
  type: "string";
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  default?: string;
}

interface NumberField extends FieldBase {
  type: "number";
  int: boolean;
  min?: number;
  max?: number;
  default?: number;
}

interface BooleanField extends FieldBase {
  type: "boolean";
  default?: boolean;
}

interface SelectField extends FieldBase {
  type: "select";
  options: { value: string; label: string }[];
  multiple: boolean;
  minItems?: number;
  maxItems?: number;
  default?: string | string[];
}

export type PluginField =
  | StringField
  | NumberField
  | BooleanField
  | SelectField;

/** Why a value does not fit its field. `limit` is the bound it broke, when it has one. */
export interface FieldIssue {
  field: string;
  code:
    | "required"
    | "type"
    | "pattern"
    | "minLength"
    | "maxLength"
    | "int"
    | "min"
    | "max"
    | "option"
    | "minItems"
    | "maxItems";
  limit?: number;
}
