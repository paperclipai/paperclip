import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Plus,
  Trash2,
} from "lucide-react";
import { isUuidLike, type EnvSecretRefBinding } from "@paperclipai/shared";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SecretBindingPicker, type SecretBindingValue } from "./SecretBindingPicker";
import { ConfigRefPicker, useRefNameResolver } from "./ConfigRefPicker";
import {
  isFieldShown,
  migrateDeprecatedValues,
  refKindOf,
  refKindsInTemplate,
  renderSummary,
  renderTemplate,
  resolveSuggestions,
  sectionsOf,
  summarySegmentsOf,
  withDefaults,
  type RefKind,
} from "./json-schema-form-extensions";

export { migrateDeprecatedValues };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Threshold for string length above which a Textarea is used instead of a standard Input.
 */
const TEXTAREA_THRESHOLD = 200;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Subset of JSON Schema properties we understand for form rendering.
 * We intentionally keep this loose (`Record<string, unknown>`) at the top
 * level to match the `JsonSchema` type in shared, but narrow internally.
 */
export interface JsonSchemaNode {
  type?: string | string[];
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  examples?: unknown[];
  const?: unknown;
  format?: string;

  // String constraints
  minLength?: number;
  maxLength?: number;
  pattern?: string;

  // Number constraints
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;

  // Object
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  additionalProperties?: boolean | JsonSchemaNode;

  // Array
  items?: JsonSchemaNode;
  minItems?: number;
  maxItems?: number;

  // Metadata
  readOnly?: boolean;
  writeOnly?: boolean;

  // Paperclip extensions
  /**
   * When true, the field is hidden behind an "Advanced options" disclosure
   * in the top-level `JsonSchemaForm`. Defaults to false (essential).
   */
  "x-paperclip-advanced"?: boolean;
  /**
   * Optional sub-section name used to group advanced fields under headings
   * inside the disclosure (e.g. "SSH access", "VM resources"). Ignored when
   * `x-paperclip-advanced` is not true.
   */
  "x-paperclip-group"?: string;
  /**
   * Sections of an object, in order: `[{ id, title, description?, collapsed? }]`.
   * Properties join one with `x-paperclip-section`; the rest render first.
   */
  "x-paperclip-sections"?: Array<{ id: string; title: string; description?: string; collapsed?: boolean }>;
  /** The `x-paperclip-sections` id this property renders under. */
  "x-paperclip-section"?: string;
  /**
   * Render the field only when the condition(s) hold, e.g.
   * `{ field: "authMode", equals: "connection" }`. A path starting with "/"
   * reads the root config; otherwise the current object. Hidden fields keep
   * their value and are not validated.
   */
  "x-paperclip-show-when"?: unknown;
  /** Never render the field; its saved value is kept. */
  "x-paperclip-hidden"?: boolean;
  /**
   * A legacy field: never rendered, value kept. With `{ replacedBy: "key" }`
   * its value is copied into the sibling `key` on load when that is empty.
   */
  "x-paperclip-deprecated"?: boolean | { replacedBy?: string };
  /** "agent-picker" | "project-picker" | "goal-picker" | "connection-picker": a searchable picker storing the ID. */
  "x-paperclip-widget"?: string;
  /** Array of objects: header template of each item, e.g. "{kind} = {match} → {agentId|agent}". */
  "x-paperclip-item-title"?: string;
  /** Object: "row" lays the fields out on one line without per-field descriptions. */
  "x-paperclip-layout"?: string;
  /** Object: render its fields in place, without the collapsible box. */
  "x-paperclip-flat"?: boolean;
  /** String: suggested values (a datalist), fixed or read from other fields. */
  "x-paperclip-suggestions"?: unknown;
  /** Root object: summary segments shown above the form, `{path|filter}` placeholders. */
  "x-paperclip-summary"?: unknown;
  /** Secret-ref: secrets whose name contains this text are listed first. */
  "x-paperclip-secret-match"?: string;

  // Allow extra keys
  [key: string]: unknown;
}

export interface JsonSchemaFormProps {
  /** The JSON Schema to render. */
  schema: JsonSchemaNode;
  /** Current form values. */
  values: Record<string, unknown>;
  /** Called whenever any field value changes. */
  onChange: (values: Record<string, unknown>) => void;
  /** Validation errors keyed by JSON pointer path (e.g. "/apiKey"). */
  errors?: Record<string, string>;
  /** If true, all fields are disabled. */
  disabled?: boolean;
  /** Additional CSS class for the root container. */
  className?: string;
  /** Label for the disclosure that hides advanced fields. Defaults to "Advanced options". */
  advancedLabel?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Resolve the primary type string from a schema node. */
export function resolveType(schema: JsonSchemaNode): string {
  if (schema.enum) return "enum";
  if (schema.const !== undefined) return "const";
  if (schema.format === "secret-ref") return "secret-ref";
  const refKind = refKindOf(schema);
  if (refKind) return `${refKind}-ref`;
  if (Array.isArray(schema.type)) {
    // Use the first non-null type
    return schema.type.find((t) => t !== "null") ?? "string";
  }
  return schema.type ?? "string";
}

/** Human-readable label from schema title or property key. */
export function labelFromKey(key: string, schema: JsonSchemaNode): string {
  if (schema.title) return schema.title;
  // Convert camelCase / snake_case to Title Case
  return key
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Produce a sensible default value for a schema node.
 *
 * Optional scalar fields (string, number, integer, secret-ref) without an
 * explicit `default` return `undefined` so they stay out of the submitted
 * payload — otherwise an empty field would round-trip as `""` or `0` and
 * trip server-side "X must be greater than 0 when provided" style validators.
 */
export function getDefaultForSchema(schema: JsonSchemaNode): unknown {
  if (schema.default !== undefined) return schema.default;

  const type = resolveType(schema);
  switch (type) {
    case "string":
    case "secret-ref":
    case "agent-ref":
    case "project-ref":
    case "goal-ref":
    case "connection-ref":
    case "number":
    case "integer":
      return undefined;
    case "boolean":
      return false;
    case "enum":
      return undefined;
    case "array":
      return [];
    case "object": {
      if (!schema.properties) return {};
      const obj: Record<string, unknown> = {};
      const requiredProperties = new Set(schema.required ?? []);
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        // An optional object with no explicit default must stay absent until
        // the user supplies a value. Materializing `{}` here makes recursive
        // validation require all of its children even when the object was
        // never touched.
        if (
          resolveType(propSchema) === "object" &&
          !requiredProperties.has(key) &&
          propSchema.default === undefined
        ) {
          continue;
        }
        const def = getDefaultForSchema(propSchema);
        if (def !== undefined) obj[key] = def;
      }
      return obj;
    }
    default:
      return undefined;
  }
}

/** Validate a single field value against schema constraints. Returns error string or null. */
export function validateField(
  value: unknown,
  schema: JsonSchemaNode,
  isRequired: boolean,
): string | null {
  const type = resolveType(schema);

  // Required check
  if (isRequired && (value === undefined || value === null || value === "")) {
    return "This field is required";
  }

  // Skip further validation if empty and not required
  if (value === undefined || value === null || value === "") return null;

  if (type === "secret-ref" && isSecretRefBinding(value)) {
    return null;
  }
  if (type === "secret-ref" && typeof value === "object") {
    return "Invalid secret reference";
  }
  if (type === "object" && (typeof value !== "object" || Array.isArray(value))) {
    return "Enter a valid JSON object";
  }

  if (type === "string" || type === "secret-ref" || type.endsWith("-ref")) {
    const str = String(value);
    if (schema.minLength != null && str.length < schema.minLength) {
      return `Must be at least ${schema.minLength} characters`;
    }
    if (schema.maxLength != null && str.length > schema.maxLength) {
      return `Must be at most ${schema.maxLength} characters`;
    }
    if (schema.pattern) {
      // Guard against ReDoS: reject overly complex patterns from plugin JSON Schemas.
      // Limit pattern length and run the regex with a defensive try/catch.
      const MAX_PATTERN_LENGTH = 512;
      if (schema.pattern.length <= MAX_PATTERN_LENGTH) {
        try {
          const re = new RegExp(schema.pattern);
          if (!re.test(str)) {
            return `Must match pattern: ${schema.pattern}`;
          }
        } catch {
          // Invalid regex in schema — skip
        }
      }
    }
  }

  if (type === "number" || type === "integer") {
    const num = Number(value);
    if (isNaN(num)) return "Must be a valid number";
    if (schema.minimum != null && num < schema.minimum) {
      return `Must be at least ${schema.minimum}`;
    }
    if (schema.maximum != null && num > schema.maximum) {
      return `Must be at most ${schema.maximum}`;
    }
    if (schema.exclusiveMinimum != null && num <= schema.exclusiveMinimum) {
      return `Must be greater than ${schema.exclusiveMinimum}`;
    }
    if (schema.exclusiveMaximum != null && num >= schema.exclusiveMaximum) {
      return `Must be less than ${schema.exclusiveMaximum}`;
    }
    if (type === "integer" && !Number.isInteger(num)) {
      return "Must be a whole number";
    }
    if (schema.multipleOf != null && num % schema.multipleOf !== 0) {
      return `Must be a multiple of ${schema.multipleOf}`;
    }
  }

  if (type === "array") {
    const arr = value as unknown[];
    if (schema.minItems != null && arr.length < schema.minItems) {
      return `Must have at least ${schema.minItems} items`;
    }
    if (schema.maxItems != null && arr.length > schema.maxItems) {
      return `Must have at most ${schema.maxItems} items`;
    }
  }

  return null;
}

/** Public API for validation */
export function validateJsonSchemaForm(
  schema: JsonSchemaNode,
  values: Record<string, unknown>,
  path: string[] = [],
  root?: Record<string, unknown>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  const properties = schema.properties ?? {};
  const requiredFields = new Set(schema.required ?? []);
  const scope = withDefaults(schema, values);
  const rootScope = root ?? scope;

  for (const [key, propSchema] of Object.entries(properties)) {
    // Hidden, conditional-off, and deprecated fields keep their value unchecked.
    if (!isFieldShown(propSchema, scope, rootScope)) continue;
    const fieldPath = [...path, key];
    const errorKey = `/${fieldPath.join("/")}`;
    const value = values[key];
    const isRequired = requiredFields.has(key);
    const type = resolveType(propSchema);

    // Per-field validation
    const fieldErr = validateField(value, propSchema, isRequired);
    if (fieldErr) {
      errors[errorKey] = fieldErr;
    }

    // Recurse into objects
    if (
      type === "object" &&
      propSchema.properties &&
      typeof value === "object" &&
      value !== null
    ) {
      Object.assign(
        errors,
        validateJsonSchemaForm(propSchema, value as Record<string, unknown>, fieldPath, rootScope),
      );
    }

    // Recurse into arrays
    if (type === "array" && propSchema.items && Array.isArray(value)) {
      const itemSchema = propSchema.items as JsonSchemaNode;
      const isObjectItem = resolveType(itemSchema) === "object";

      value.forEach((item, index) => {
        const itemPath = [...fieldPath, String(index)];
        const itemErrorKey = `/${itemPath.join("/")}`;

        if (isObjectItem) {
          Object.assign(
            errors,
            validateJsonSchemaForm(
              itemSchema,
              item as Record<string, unknown>,
              itemPath,
              rootScope,
            ),
          );
        } else {
          const itemErr = validateField(item, itemSchema, false);
          if (itemErr) {
            errors[itemErrorKey] = itemErr;
          }
        }
      });
    }
  }

  return errors;
}

/** Public API for default values */
export function getDefaultValues(schema: JsonSchemaNode): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const properties = schema.properties ?? {};
  const requiredProperties = new Set(schema.required ?? []);

  for (const [key, propSchema] of Object.entries(properties)) {
    if (
      resolveType(propSchema) === "object" &&
      !requiredProperties.has(key) &&
      propSchema.default === undefined
    ) {
      continue;
    }
    const def = getDefaultForSchema(propSchema);
    if (def !== undefined) {
      result[key] = def;
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Internal Components
// ---------------------------------------------------------------------------

/** Root config values (defaults applied), read by conditional fields, suggestions, and titles. */
const FormRootContext = createContext<Record<string, unknown> | null>(null);
/** True inside a "row" layout: fields drop their descriptions (kept as a tooltip). */
const CompactContext = createContext(false);

interface FieldWrapperProps {
  label: string;
  description?: string;
  required?: boolean;
  error?: string;
  disabled?: boolean;
  children: React.ReactNode;
}

/**
 * Common wrapper for form fields that handles labels, descriptions, and error messages.
 */
const FieldWrapper = React.memo(({
  label,
  description,
  required,
  error,
  disabled,
  children,
}: FieldWrapperProps) => {
  const compact = useContext(CompactContext);
  return (
    <div className={cn(compact ? "min-w-0 space-y-1" : "space-y-2", disabled && "opacity-60")} title={compact ? description : undefined}>
      <div className="flex items-center justify-between">
        {label && (
          <Label className="text-sm font-medium">
            {label}
            {required && <span className="ml-1 text-destructive">*</span>}
          </Label>
        )}
      </div>
      {children}
      {description && !compact && (
        <p className="text-xs text-muted-foreground leading-relaxed">
          {description}
        </p>
      )}
      {error && (
        <p className="text-xs font-medium text-destructive">{error}</p>
      )}
    </div>
  );
});

FieldWrapper.displayName = "FieldWrapper";

interface FormFieldProps {
  propSchema: JsonSchemaNode;
  value: unknown;
  onChange: (val: unknown) => void;
  error?: string;
  disabled?: boolean;
  label: string;
  isRequired?: boolean;
  errors: Record<string, string>; // needed for recursion
  path: string; // needed for recursion error filtering
  /** Values of the object holding this field, for conditions and suggestions. */
  scope?: Record<string, unknown>;
}

/**
 * Specialized field for boolean (checkbox) values.
 */
const BooleanField = React.memo(({
  id,
  value,
  onChange,
  disabled,
  label,
  isRequired,
  description,
  error,
}: {
  id: string;
  value: unknown;
  onChange: (val: unknown) => void;
  disabled: boolean;
  label: string;
  isRequired?: boolean;
  description?: string;
  error?: string;
}) => {
  const compact = useContext(CompactContext);
  return (
  <div className={cn("flex items-start space-x-3 space-y-0", compact && "items-center pt-6")} title={compact ? description : undefined}>
    <Checkbox
      id={id}
      checked={!!value}
      onCheckedChange={onChange}
      disabled={disabled}
    />
    <div className="grid gap-1.5 leading-none">
      {label && (
        <Label
          htmlFor={id}
          className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70"
        >
          {label}
          {isRequired && <span className="ml-1 text-destructive">*</span>}
        </Label>
      )}
      {description && !compact && (
        <p className="text-xs text-muted-foreground">{description}</p>
      )}
      {error && (
        <p className="text-xs font-medium text-destructive">{error}</p>
      )}
    </div>
  </div>
  );
});

BooleanField.displayName = "BooleanField";

/**
 * Sentinel value for the "not configured" row of an optional enum select.
 * Radix `Select` forbids an empty-string item value, so we map the unset state
 * onto this sentinel and translate it back to `undefined` on change.
 */
const ENUM_UNSET_VALUE = "__paperclip_unset__";

function isSecretRefBinding(value: unknown): value is EnvSecretRefBinding {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { type?: unknown }).type === "secret_ref" &&
    typeof (value as { secretId?: unknown }).secretId === "string"
  );
}

/**
 * Specialized field for enum (select) values.
 */
const EnumField = React.memo(({
  value,
  onChange,
  disabled,
  label,
  isRequired,
  description,
  error,
  options,
}: {
  value: unknown;
  onChange: (val: unknown) => void;
  disabled: boolean;
  label: string;
  isRequired?: boolean;
  description?: string;
  error?: string;
  options: unknown[];
}) => {
  // Optional enums get a leading blank row so the user can express "not
  // configured"; it is also the selected row when no value is set.
  const showUnsetOption = !isRequired;
  // When every option is numeric, coerce the selected string back to a number
  // so the payload keeps the schema's integer/number type — a stringified "2"
  // would otherwise fail server-side integer validation.
  const numericOptions =
    options.length > 0 && options.every((option) => typeof option === "number");

  const isUnset = value === undefined || value === null || value === "";
  const selectValue = isUnset
    ? showUnsetOption
      ? ENUM_UNSET_VALUE
      : ""
    : String(value);

  const handleChange = (next: string) => {
    if (next === ENUM_UNSET_VALUE) {
      onChange(undefined);
      return;
    }
    onChange(numericOptions ? Number(next) : next);
  };

  return (
    <FieldWrapper
      label={label}
      description={description}
      required={isRequired}
      error={error}
      disabled={disabled}
    >
      <Select
        value={selectValue}
        onValueChange={handleChange}
        disabled={disabled}
      >
        <SelectTrigger className="w-full" aria-label={label} aria-required={isRequired}>
          <SelectValue placeholder="Select an option" />
        </SelectTrigger>
        <SelectContent>
          {showUnsetOption && (
            <SelectItem value={ENUM_UNSET_VALUE} textValue="None">
              <span className="text-muted-foreground">None</span>
            </SelectItem>
          )}
          {options.map((option) => (
            <SelectItem key={String(option)} value={String(option)}>
              {String(option)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </FieldWrapper>
  );
});

EnumField.displayName = "EnumField";

/**
 * Specialized field for secret-ref values. Renders a picker for existing
 * company secrets plus a raw-value fallback. A UUID-shaped value is treated
 * as a bound secret reference; anything else is a raw value that the server
 * converts to a stored secret on save.
 */
const SecretField = React.memo(({
  value,
  onChange,
  disabled,
  label,
  isRequired,
  description,
  error,
  defaultValue,
  maxLength,
  secretMatch,
}: {
  value: unknown;
  onChange: (val: unknown) => void;
  disabled: boolean;
  label: string;
  isRequired?: boolean;
  description?: string;
  error?: string;
  defaultValue?: unknown;
  maxLength?: number;
  secretMatch?: string;
}) => {
  const [isVisible, setIsVisible] = useState(false);
  const isTextArea = maxLength != null && maxLength > TEXTAREA_THRESHOLD;

  const secretRefValue = isSecretRefBinding(value) ? value : null;
  const stringValue = typeof value === "string" ? value : "";
  const trimmed = stringValue.trim();
  const legacySecretId = trimmed.length > 0 && isUuidLike(trimmed) ? trimmed : null;
  const isBoundToSecret = secretRefValue !== null || legacySecretId !== null;
  const hasRawValue = stringValue.length > 0 && !isBoundToSecret;

  const [showRawInput, setShowRawInput] = useState(hasRawValue);

  // Keep the raw-input panel open when the parent loads a raw value after
  // mount (e.g. an environment-config form rendering with empty defaults
  // before its API response arrives). We only promote to `true` here; manual
  // toggles off are still preserved as long as `hasRawValue` is false.
  useEffect(() => {
    if (hasRawValue) setShowRawInput(true);
  }, [hasRawValue]);

  const bindingValue: SecretBindingValue | null = secretRefValue
    ? { secretId: secretRefValue.secretId, version: secretRefValue.version }
    : legacySecretId
      ? { secretId: legacySecretId }
      : null;

  const handlePickerChange = useCallback(
    (next: SecretBindingValue | null) => {
      if (next) {
        onChange({
          type: "secret_ref",
          secretId: next.secretId,
          version: next.version ?? "latest",
        });
        setShowRawInput(false);
        setIsVisible(false);
      } else {
        onChange("");
      }
    },
    [onChange],
  );

  const rawInput = isTextArea ? (
    <div className="relative">
      {isVisible ? (
        <Textarea
          aria-label={label}
          aria-required={isRequired}
          value={stringValue}
          onChange={(e) => onChange(e.target.value)}
          placeholder={String(defaultValue ?? "")}
          disabled={disabled}
          className="min-h-(--sz-140px) pr-10 font-mono text-xs"
          aria-invalid={!!error}
        />
      ) : (
        <Textarea
          aria-label={label}
          aria-required={isRequired}
          // Render a placeholder summary instead of the secret content while
          // hidden. This avoids exposing multi-line secrets (e.g. SSH
          // private keys) on screen-shares; clicking the eye toggle reveals
          // the editable textarea above.
          value={
            stringValue.length === 0
              ? ""
              : `Sensitive — ${stringValue.length} characters hidden. Click the eye to reveal.`
          }
          readOnly
          placeholder={String(defaultValue ?? "")}
          disabled={disabled}
          className="min-h-(--sz-140px) pr-10 font-mono text-xs italic text-muted-foreground"
          aria-invalid={!!error}
        />
      )}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="absolute right-0 top-0 px-3 py-2 hover:bg-transparent"
        onClick={() => setIsVisible(!isVisible)}
        disabled={disabled}
      >
        {isVisible ? (
          <EyeOff className="h-4 w-4 text-muted-foreground" />
        ) : (
          <Eye className="h-4 w-4 text-muted-foreground" />
        )}
        <span className="sr-only">
          {isVisible ? "Hide secret" : "Show secret"}
        </span>
      </Button>
    </div>
  ) : (
    <div className="relative">
      <Input
        aria-label={label}
        aria-required={isRequired}
        type={isVisible ? "text" : "password"}
        value={stringValue}
        onChange={(e) => onChange(e.target.value)}
        placeholder={String(defaultValue ?? "")}
        disabled={disabled}
        className="pr-10"
        aria-invalid={!!error}
      />
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="absolute right-0 top-0 h-full px-3 py-2 hover:bg-transparent"
        onClick={() => setIsVisible(!isVisible)}
        disabled={disabled}
      >
        {isVisible ? (
          <EyeOff className="h-4 w-4 text-muted-foreground" />
        ) : (
          <Eye className="h-4 w-4 text-muted-foreground" />
        )}
        <span className="sr-only">
          {isVisible ? "Hide secret" : "Show secret"}
        </span>
      </Button>
    </div>
  );

  return (
    <FieldWrapper
      label={label}
      description={
        description ||
        "Pick an existing organization secret, or paste a raw value (Paperclip will store it as a secret on save)."
      }
      required={isRequired}
      error={error}
      disabled={disabled}
    >
      <div className="space-y-2">
        <SecretBindingPicker
          value={bindingValue}
          onChange={handlePickerChange}
          label=""
          placeholder="Select an existing secret"
          allowVersionSelector={false}
          emptyHint="No active secrets yet. Create one or paste a raw value below."
          disabled={disabled}
          nameMatch={secretMatch}
        />
        {!isBoundToSecret ? (
          showRawInput ? (
            <div className="space-y-1">
              {rawInput}
              {!hasRawValue ? (
                <button
                  type="button"
                  className="text-(length:--text-micro) text-muted-foreground hover:text-foreground"
                  onClick={() => {
                    setShowRawInput(false);
                    setIsVisible(false);
                  }}
                  disabled={disabled}
                >
                  Hide raw value input
                </button>
              ) : null}
            </div>
          ) : (
            <button
              type="button"
              className="text-(length:--text-micro) text-muted-foreground hover:text-foreground"
              onClick={() => setShowRawInput(true)}
              disabled={disabled}
            >
              Or paste a raw value
            </button>
          )
        ) : null}
      </div>
    </FieldWrapper>
  );
});

SecretField.displayName = "SecretField";

/**
 * Specialized field for numeric (number/integer) values.
 */
const NumberField = React.memo(({
  id,
  value,
  onChange,
  disabled,
  label,
  isRequired,
  description,
  error,
  defaultValue,
  type,
  minimum,
  maximum,
  suggestions,
}: {
  id: string;
  value: unknown;
  onChange: (val: unknown) => void;
  disabled: boolean;
  label: string;
  isRequired?: boolean;
  description?: string;
  error?: string;
  defaultValue?: unknown;
  type: "number" | "integer";
  minimum?: number;
  maximum?: number;
  suggestions?: unknown[];
}) => {
  const hasSuggestions = Array.isArray(suggestions) && suggestions.length > 0;
  // Sanitize the path-based id so it is a valid CSS/HTML identifier (paths can contain "/").
  const listId = hasSuggestions ? `${id.replace(/[^a-zA-Z0-9_-]/g, "-")}-suggestions` : undefined;
  return (
    <FieldWrapper
      label={label}
      description={description}
      required={isRequired}
      error={error}
      disabled={disabled}
    >
      <Input
        aria-label={label}
        aria-required={isRequired}
        type="number"
        step={type === "integer" ? "1" : "any"}
        min={minimum}
        max={maximum}
        list={listId}
        value={value !== undefined ? String(value) : ""}
        onChange={(e) => {
          const val = e.target.value;
          const trimmed = val.trim();
          onChange(trimmed === "" ? undefined : Number(trimmed));
        }}
        placeholder={String(defaultValue ?? "")}
        disabled={disabled}
        aria-invalid={!!error}
      />
      {listId ? (
        <datalist id={listId}>
          {suggestions!.map((suggestion) => (
            <option key={String(suggestion)} value={String(suggestion)} />
          ))}
        </datalist>
      ) : null}
    </FieldWrapper>
  );
});

NumberField.displayName = "NumberField";

/**
 * Specialized field for string values, rendering either an Input or Textarea based on length or format.
 */
const StringField = React.memo(({
  value,
  onChange,
  disabled,
  label,
  isRequired,
  description,
  error,
  defaultValue,
  format,
  maxLength,
  suggestions,
}: {
  value: unknown;
  onChange: (val: unknown) => void;
  disabled: boolean;
  label: string;
  isRequired?: boolean;
  description?: string;
  error?: string;
  defaultValue?: unknown;
  format?: string;
  maxLength?: number;
  suggestions?: string[];
}) => {
  const isTextArea = format === "textarea" || (maxLength && maxLength > TEXTAREA_THRESHOLD);
  const listId = `jsf-suggest-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const hasSuggestions = !isTextArea && Array.isArray(suggestions) && suggestions.length > 0;
  return (
    <FieldWrapper
      label={label}
      description={description}
      required={isRequired}
      error={error}
      disabled={disabled}
    >
      {isTextArea ? (
        <Textarea
          aria-label={label}
          aria-required={isRequired}
          value={String(value ?? "")}
          onChange={(e) => onChange(e.target.value)}
          placeholder={String(defaultValue ?? "")}
          disabled={disabled}
          className="min-h-(--sz-100px)"
          aria-invalid={!!error}
        />
      ) : (
        <Input
          aria-label={label}
          aria-required={isRequired}
          type="text"
          list={hasSuggestions ? listId : undefined}
          value={String(value ?? "")}
          onChange={(e) => onChange(e.target.value)}
          placeholder={String(defaultValue ?? "")}
          disabled={disabled}
          aria-invalid={!!error}
        />
      )}
      {hasSuggestions ? (
        <datalist id={listId} data-testid="jsf-suggestions">
          {suggestions!.map((suggestion) => (
            <option key={suggestion} value={suggestion} />
          ))}
        </datalist>
      ) : null}
    </FieldWrapper>
  );
});

StringField.displayName = "StringField";

/**
 * Specialized field for array values, handling dynamic addition and removal of items.
 */
const ArrayField = React.memo(({
  propSchema,
  value,
  onChange,
  error,
  disabled,
  label,
  errors,
  path,
  scope,
}: {
  propSchema: JsonSchemaNode;
  value: unknown;
  onChange: (val: unknown) => void;
  error?: string;
  disabled: boolean;
  label: string;
  errors: Record<string, string>;
  path: string;
  scope?: Record<string, unknown>;
}) => {
  const items = Array.isArray(value) ? value : [];
  const itemSchema = propSchema.items as JsonSchemaNode;
  const isComplex = resolveType(itemSchema) === "object";
  const isRow = isComplex && itemSchema["x-paperclip-layout"] === "row";
  const itemTitle = typeof propSchema["x-paperclip-item-title"] === "string" ? propSchema["x-paperclip-item-title"] : null;
  const itemErrors = (index: number) => Object.fromEntries(
    Object.entries(errors)
      .filter(([errPath]) => errPath.startsWith(`${path}/${index}/`))
      .map(([errPath, err]) => [errPath.slice(`${path}/${index}`.length), err]),
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <Label className="text-sm font-medium">{label}</Label>
          {propSchema.description && (
            <p className="text-xs text-muted-foreground">
              {propSchema.description}
            </p>
          )}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={
            disabled ||
            (propSchema.maxItems !== undefined &&
              items.length >= (propSchema.maxItems as number))
          }
          onClick={() => {
            const newItem = getDefaultForSchema(itemSchema);
            onChange([...items, newItem]);
          }}
        >
          <Plus className="mr-2 h-4 w-4" />
          {isComplex ? "Add item" : "Add"}
        </Button>
      </div>

      <div className="space-y-3">
        {items.map((item, index) => (
          <div
            key={index}
            className="group relative flex items-start space-x-2 rounded-lg border p-3"
          >
            <div className="min-w-0 flex-1">
              {isComplex ? (
                <ArrayItemTitle template={itemTitle} item={item} index={index} />
              ) : null}
              {isRow ? (
                <CompactContext.Provider value>
                  <JsonSchemaForm
                    schema={itemSchema}
                    values={(item as Record<string, unknown>) ?? {}}
                    onChange={(newVal) => {
                      const newItems = [...items];
                      newItems[index] = newVal;
                      onChange(newItems);
                    }}
                    disabled={disabled}
                    errors={itemErrors(index)}
                  />
                </CompactContext.Provider>
              ) : (
                <FormField
                  propSchema={itemSchema}
                  value={item}
                  label=""
                  path={`${path}/${index}`}
                  onChange={(newVal) => {
                    const newItems = [...items];
                    newItems[index] = newVal;
                    onChange(newItems);
                  }}
                  disabled={disabled}
                  errors={errors}
                  scope={scope}
                />
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-8 w-8 text-muted-foreground hover:text-destructive"
              disabled={
                disabled ||
                (propSchema.minItems !== undefined &&
                  items.length <= (propSchema.minItems as number))
              }
              onClick={() => {
                const newItems = [...items];
                newItems.splice(index, 1);
                onChange(newItems);
              }}
            >
              <Trash2 className="h-4 w-4" />
              <span className="sr-only">Remove item</span>
            </Button>
          </div>
        ))}
        {items.length === 0 && (
          <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
            No items added yet.
          </div>
        )}
      </div>
      {error && (
        <p className="text-xs font-medium text-destructive">{error}</p>
      )}
    </div>
  );
});

ArrayField.displayName = "ArrayField";

/** Header of an array item: its `x-paperclip-item-title` template filled with the item's values, else "Item N". */
function ArrayItemTitle({ template, item, index }: { template: string | null; item: unknown; index: number }) {
  if (!template) {
    return (
      <div className="mb-2 truncate text-xs font-medium text-muted-foreground" data-testid="jsf-item-title">
        Item {index + 1}
      </div>
    );
  }
  return <TemplatedItemTitle template={template} item={item} index={index} />;
}

function TemplatedItemTitle({ template, item, index }: { template: string; item: unknown; index: number }) {
  const root = useContext(FormRootContext) ?? undefined;
  const kinds = useMemo(() => refKindsInTemplate(template), [template]);
  const resolveName = useRefNameResolver(kinds);
  const scope = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : undefined;
  const text = renderTemplate(template, scope, root, resolveName);
  return (
    <div className="mb-2 truncate text-xs font-medium text-muted-foreground" data-testid="jsf-item-title">
      {text || `Item ${index + 1}`}
    </div>
  );
}

/** MCP execution tools often accept an arbitrary object rather than fixed fields. */
function JsonObjectField({ value, onChange, disabled, label, error }: {
  value: unknown; onChange: (value: unknown) => void; disabled: boolean; label: string; error?: string;
}) {
  const format = (next: unknown) => typeof next === "string" ? next : JSON.stringify(next ?? {}, null, 2);
  const [text, setText] = useState(() => format(value));
  const emitted = useRef(value);
  useEffect(() => {
    if (value !== emitted.current) setText(format(value));
    emitted.current = value;
  }, [value]);
  const change = (text: string) => {
    setText(text);
    let next: unknown = text.trim() ? text : undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) next = parsed;
    } catch { /* Preserve invalid input so validation prevents submitting stale arguments. */ }
    emitted.current = next;
    onChange(next);
  };
  return <div className="space-y-2">
    <Textarea aria-label={`${label} JSON`} aria-invalid={!!error} value={text} onChange={(event) => change(event.target.value)} disabled={disabled} rows={5} className="font-mono text-sm" />
    <p className="text-xs text-muted-foreground">Enter a JSON object using the action's argument names.</p>
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </div>;
}

/**
 * Specialized field for object values, handling recursive rendering of nested properties.
 */
const ObjectField = React.memo(({
  propSchema,
  value,
  onChange,
  disabled,
  label,
  errors,
  path,
}: {
  propSchema: JsonSchemaNode;
  value: unknown;
  onChange: (val: unknown) => void;
  disabled: boolean;
  label: string;
  errors: Record<string, string>;
  path: string;
}) => {
  const [isCollapsed, setIsCollapsed] = useState(false);
  const handleObjectChange = (newVal: Record<string, unknown>) => {
    onChange(newVal);
  };
  const nestedErrors = Object.fromEntries(
    Object.entries(errors)
      .filter(([errPath]) => errPath.startsWith(`${path}/`))
      .map(([errPath, err]) => [errPath.slice(path.length), err]),
  );

  if (propSchema["x-paperclip-flat"] === true && Object.keys(propSchema.properties ?? {}).length > 0) {
    return (
      <JsonSchemaForm
        schema={propSchema}
        values={(value as Record<string, unknown>) ?? {}}
        onChange={handleObjectChange}
        disabled={disabled}
        errors={nestedErrors}
      />
    );
  }

  return (
    <div className="space-y-3 rounded-lg border p-4">
      <button
        type="button"
        className="flex w-full items-center justify-between"
        onClick={() => setIsCollapsed(!isCollapsed)}
      >
        <div className="text-left">
          <Label className="cursor-pointer text-sm font-semibold">
            {label}
          </Label>
          {propSchema.description && (
            <p className="text-xs text-muted-foreground">
              {propSchema.description}
            </p>
          )}
        </div>
        {isCollapsed ? (
          <ChevronRight className="h-4 w-4 text-muted-foreground" />
        ) : (
          <ChevronDown className="h-4 w-4 text-muted-foreground" />
        )}
      </button>

      {!isCollapsed && (
        <div className="pt-2">
          {Object.keys(propSchema.properties ?? {}).length === 0 && propSchema.additionalProperties !== false
            ? <JsonObjectField value={value} onChange={onChange} disabled={disabled} label={label} error={errors[path]} />
            : <JsonSchemaForm
            schema={propSchema}
            values={(value as Record<string, unknown>) ?? {}}
            onChange={handleObjectChange}
            disabled={disabled}
            errors={nestedErrors}
          />}
        </div>
      )}
    </div>
  );
});

ObjectField.displayName = "ObjectField";

/**
 * Orchestrator component that selects and renders the appropriate field type based on the schema node.
 */
const FormField = React.memo(({
  propSchema,
  value,
  onChange,
  error,
  disabled,
  label,
  isRequired,
  errors,
  path,
  scope,
}: FormFieldProps) => {
  const type = resolveType(propSchema);
  const isReadOnly = disabled || propSchema.readOnly === true;
  const root = useContext(FormRootContext) ?? undefined;

  switch (type) {
    case "boolean":
      return (
        <BooleanField
          id={path}
          value={value}
          onChange={onChange}
          disabled={isReadOnly}
          label={label}
          isRequired={isRequired}
          description={propSchema.description}
          error={error}
        />
      );

    case "enum":
      return (
        <EnumField
          value={value}
          onChange={onChange}
          disabled={isReadOnly}
          label={label}
          isRequired={isRequired}
          description={propSchema.description}
          error={error}
          options={propSchema.enum ?? []}
        />
      );

    case "agent-ref":
    case "project-ref":
    case "goal-ref":
    case "connection-ref":
      return (
        <FieldWrapper
          label={label}
          description={propSchema.description}
          required={isRequired}
          error={error}
          disabled={isReadOnly}
        >
          <ConfigRefPicker
            kind={type.slice(0, -"-ref".length) as RefKind}
            value={typeof value === "string" ? value : null}
            onChange={onChange}
            disabled={isReadOnly}
            label={label}
            isRequired={isRequired}
          />
        </FieldWrapper>
      );

    case "secret-ref":
      return (
        <SecretField
          value={value}
          onChange={onChange}
          disabled={isReadOnly}
          label={label}
          isRequired={isRequired}
          description={propSchema.description}
          error={error}
          defaultValue={propSchema.default}
          maxLength={typeof propSchema.maxLength === "number" ? propSchema.maxLength : undefined}
          secretMatch={typeof propSchema["x-paperclip-secret-match"] === "string" ? propSchema["x-paperclip-secret-match"] : undefined}
        />
      );

    case "number":
    case "integer":
      return (
        <NumberField
          id={path}
          value={value}
          onChange={onChange}
          disabled={isReadOnly}
          label={label}
          isRequired={isRequired}
          description={propSchema.description}
          error={error}
          defaultValue={propSchema.default}
          type={type as "number" | "integer"}
          minimum={typeof propSchema.minimum === "number" ? propSchema.minimum : undefined}
          maximum={typeof propSchema.maximum === "number" ? propSchema.maximum : undefined}
          suggestions={Array.isArray(propSchema.examples) ? propSchema.examples : undefined}
        />
      );

    case "array":
      return (
        <ArrayField
          propSchema={propSchema}
          value={value}
          onChange={onChange}
          error={error}
          disabled={isReadOnly}
          label={label}
          errors={errors}
          path={path}
          scope={scope}
        />
      );

    case "object":
      return (
        <ObjectField
          propSchema={propSchema}
          value={value}
          onChange={onChange}
          disabled={isReadOnly}
          label={label}
          errors={errors}
          path={path}
        />
      );

    default: // string
      return (
        <StringField
          value={value}
          onChange={onChange}
          disabled={isReadOnly}
          label={label}
          isRequired={isRequired}
          description={propSchema.description}
          error={error}
          defaultValue={propSchema.default}
          format={propSchema.format}
          maxLength={propSchema.maxLength}
          suggestions={resolveSuggestions(propSchema, scope, root)}
        />
      );
  }
});

FormField.displayName = "FormField";

// ---------------------------------------------------------------------------
// Main Component
// ---------------------------------------------------------------------------

/**
 * Main JsonSchemaForm component.
 * Renders a form based on a subset of JSON Schema specification.
 * Supports primitive types, enums, secrets, objects, and arrays with recursion.
 */
export function JsonSchemaForm({
  schema,
  values,
  onChange,
  errors = {},
  disabled,
  className,
  advancedLabel = "Advanced options",
}: JsonSchemaFormProps) {
  const type = resolveType(schema);
  // The outermost form owns the root values; nested forms (objects, row items)
  // read conditions and suggestions against the same root.
  const parentRoot = useContext(FormRootContext);

  const handleRootScalarChange = useCallback((newVal: unknown) => {
    // If root is a scalar, values IS the value
    onChange(newVal as Record<string, unknown>);
  }, [onChange]);

  // If it's a scalar at root, render a single FormField
  if (type !== "object") {
    return (
      <div className={className}>
        <FormField
          propSchema={schema}
          value={values}
          label=""
          path=""
          onChange={handleRootScalarChange}
          disabled={disabled}
          errors={errors}
        />
      </div>
    );
  }

  const isRoot = parentRoot === null;
  const scope = useMemo(() => withDefaults(schema, values), [schema, values]);
  const root = parentRoot ?? scope;

  // Memoize to avoid re-renders when parent provides new object references
  const properties = useMemo(() => schema.properties ?? {}, [schema.properties]);
  const requiredFields = useMemo(
    () => new Set(schema.required ?? []),
    [schema.required],
  );
  const sections = useMemo(() => sectionsOf(schema), [schema]);
  const isRow = schema["x-paperclip-layout"] === "row" && !isRoot;

  const handleFieldChange = useCallback(
    (key: string, value: unknown) => {
      onChange({ ...values, [key]: value });
    },
    [onChange, values],
  );

  const { essentials, sectionFields, advancedGroups, advancedKeys, keySection } = useMemo(() => {
    const essentials: Array<[string, JsonSchemaNode]> = [];
    // Preserve original key order while bucketing into groups.
    const groupOrder: string[] = [];
    const groups = new Map<string, Array<[string, JsonSchemaNode]>>();
    const advancedKeys = new Set<string>();
    const sectionIds = new Set(sections.map((s) => s.id));
    const sectionFields = new Map<string, Array<[string, JsonSchemaNode]>>();
    const keySection = new Map<string, string>();
    const DEFAULT_GROUP = "More options";

    for (const entry of Object.entries(properties)) {
      const [key, propSchema] = entry;
      const section = propSchema["x-paperclip-section"];
      if (typeof section === "string" && sectionIds.has(section)) {
        if (!sectionFields.has(section)) sectionFields.set(section, []);
        sectionFields.get(section)!.push(entry);
        keySection.set(key, section);
      } else if (propSchema["x-paperclip-advanced"] === true) {
        advancedKeys.add(key);
        const rawGroup = propSchema["x-paperclip-group"];
        const group = typeof rawGroup === "string" && rawGroup.length > 0
          ? rawGroup
          : DEFAULT_GROUP;
        if (!groups.has(group)) {
          groups.set(group, []);
          groupOrder.push(group);
        }
        groups.get(group)!.push(entry);
      } else {
        essentials.push(entry);
      }
    }

    return {
      essentials,
      sectionFields,
      keySection,
      advancedGroups: groupOrder.map((group) => ({
        group,
        fields: groups.get(group)!,
      })),
      advancedKeys,
    };
  }, [properties, sections]);

  const shown = useCallback(
    ([, propSchema]: [string, JsonSchemaNode]) => isFieldShown(propSchema, scope, root),
    [scope, root],
  );

  const hasAdvanced = advancedGroups.some(({ fields }) => fields.some(shown));

  const topKeysWithErrors = useMemo(() => {
    const keys = new Set<string>();
    for (const errorKey of Object.keys(errors)) {
      // Top-level errors arrive as "/<key>" or "/<key>/<...>".
      const stripped = errorKey.startsWith("/") ? errorKey.slice(1) : errorKey;
      keys.add(stripped.split("/")[0]!);
    }
    return keys;
  }, [errors]);

  const hasAdvancedError = useMemo(
    () => hasAdvanced && [...topKeysWithErrors].some((key) => advancedKeys.has(key)),
    [topKeysWithErrors, advancedKeys, hasAdvanced],
  );

  const [isAdvancedOpen, setIsAdvancedOpen] = useState(false);
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({});

  // Force the disclosure open when a validation error lands on a hidden field
  // so the user can see and fix it. Never auto-close — once open, the user
  // controls collapse.
  useEffect(() => {
    if (hasAdvancedError) setIsAdvancedOpen(true);
  }, [hasAdvancedError]);
  useEffect(() => {
    const withErrors = [...topKeysWithErrors].map((key) => keySection.get(key)).filter((id): id is string => Boolean(id));
    if (withErrors.length > 0) {
      setOpenSections((current) => ({ ...current, ...Object.fromEntries(withErrors.map((id) => [id, true])) }));
    }
  }, [topKeysWithErrors, keySection]);

  const content = (() => {
    if (Object.keys(properties).length === 0) {
      return (
        <div
          className={cn(
            "py-4 text-center text-sm text-muted-foreground",
            className,
          )}
        >
          No configuration options available.
        </div>
      );
    }

    const renderField = ([key, propSchema]: [string, JsonSchemaNode]) => {
      const value = values[key];
      const isRequired = requiredFields.has(key);
      const error = errors[`/${key}`];
      const label = labelFromKey(key, propSchema);
      const path = `/${key}`;

      return (
        <FormField
          key={key}
          propSchema={propSchema}
          value={value}
          onChange={(val) => handleFieldChange(key, val)}
          error={error}
          disabled={disabled}
          label={label}
          isRequired={isRequired}
          errors={errors}
          path={path}
          scope={scope}
        />
      );
    };

    if (isRow) {
      const fields = Object.entries(properties).filter(shown);
      return (
        <div
          className={cn("grid items-start gap-3", className)}
          style={{ gridTemplateColumns: fields.map(([, p]) => (resolveType(p) === "boolean" ? "auto" : "minmax(0, 1fr)")).join(" ") }}
        >
          {fields.map(renderField)}
        </div>
      );
    }

    return (
      <div className={cn("space-y-6", className)}>
        {isRoot ? <ConfigSummary schema={schema} values={values} /> : null}

        {essentials.filter(shown).map(renderField)}

        {sections.map((section) => {
          const fields = (sectionFields.get(section.id) ?? []).filter(shown);
          if (fields.length === 0) return null;
          const collapsible = section.collapsed === true;
          const open = !collapsible || openSections[section.id] === true;
          return (
            <section key={section.id} className="space-y-4 rounded-lg border p-4" data-testid={`jsf-section-${section.id}`}>
              <button
                type="button"
                className={cn("flex w-full items-start justify-between text-left", !collapsible && "cursor-default")}
                onClick={collapsible ? () => setOpenSections((current) => ({ ...current, [section.id]: !open })) : undefined}
                aria-expanded={collapsible ? open : undefined}
                tabIndex={collapsible ? 0 : -1}
              >
                <div>
                  <h3 className="text-sm font-semibold">{section.title}</h3>
                  {section.description ? (
                    <p className="text-xs text-muted-foreground">{section.description}</p>
                  ) : null}
                </div>
                {collapsible ? (
                  open ? (
                    <ChevronDown className="h-4 w-4 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-muted-foreground" />
                  )
                ) : null}
              </button>
              {open ? <div className="space-y-6">{fields.map(renderField)}</div> : null}
            </section>
          );
        })}

        {hasAdvanced && (
          <div className="space-y-3 rounded-lg border border-dashed">
            <button
              type="button"
              className="flex w-full items-center justify-between px-4 py-3 text-left"
              onClick={() => setIsAdvancedOpen((open) => !open)}
              aria-expanded={isAdvancedOpen}
            >
              <span className="text-sm font-medium">{advancedLabel}</span>
              {isAdvancedOpen ? (
                <ChevronDown className="h-4 w-4 text-muted-foreground" />
              ) : (
                <ChevronRight className="h-4 w-4 text-muted-foreground" />
              )}
            </button>

            {isAdvancedOpen && (
              <div className="space-y-6 px-4 pb-4">
                {advancedGroups.map(({ group, fields }) => {
                  const visible = fields.filter(shown);
                  if (visible.length === 0) return null;
                  return (
                    <div key={group} className="space-y-4">
                      <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {group}
                      </div>
                      <div className="space-y-6">
                        {visible.map(renderField)}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    );
  })();

  return isRoot ? (
    <FormRootContext.Provider value={root}>
      <CompactContext.Provider value={false}>{content}</CompactContext.Provider>
    </FormRootContext.Provider>
  ) : content;
}

/** The root schema's `x-paperclip-summary`, filled with the current values. */
function ConfigSummary({ schema, values }: { schema: JsonSchemaNode; values: Record<string, unknown> }) {
  // Only schemas with a summary load names (and need the company context).
  if (summarySegmentsOf(schema).length === 0) return null;
  return <ConfigSummaryLines schema={schema} values={values} />;
}

function ConfigSummaryLines({ schema, values }: { schema: JsonSchemaNode; values: Record<string, unknown> }) {
  const segments = useMemo(() => summarySegmentsOf(schema), [schema]);
  const kinds = useMemo(
    () => [...new Set(segments.flatMap((segment) => refKindsInTemplate(segment.text)))],
    [segments],
  );
  const resolveName = useRefNameResolver(kinds);
  if (segments.length === 0) return null;
  const lines = renderSummary(schema, values, resolveName);
  if (lines.length === 0) return null;
  return (
    <div className="rounded-lg border bg-muted/40 px-4 py-3 text-sm" data-testid="jsf-summary">
      {lines.join("; ")}.
    </div>
  );
}
