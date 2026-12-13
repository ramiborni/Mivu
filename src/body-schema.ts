import { isDeepStrictEqual } from "node:util";
import { isRecord } from "./http-tool";

/**
 * Checks a JSON request body against the schema subset that `bodySchema` keeps when a write is registered:
 * type, properties, required, items, additionalProperties, enum, const, and the string, number and array bounds.
 * `format` is informational and not checked. Returns one message per failure; an empty list means the body is valid.
 */
export function validateBody(schema: Record<string, unknown> | undefined, body: unknown): string[] {
  if (!schema) return body === undefined ? [] : ["$ must be absent: the operation takes no body"];
  if (body === undefined) return ["$ is required"];
  const errors: string[] = [];
  check(schema, body, "$", errors);
  return errors;
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function hasType(value: unknown, type: string) {
  if (type === "integer") return Number.isInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeOf(value) === type;
}

function check(schema: Record<string, unknown>, value: unknown, path: string, errors: string[]) {
  if (schema.type !== undefined) {
    const types = (Array.isArray(schema.type) ? schema.type : [schema.type]) as string[];
    if (!types.some((type) => hasType(value, type))) {
      errors.push(path + " must be " + types.join(" or "));
      return;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => isDeepStrictEqual(option, value))) {
    errors.push(path + " is not one of the allowed values");
  }
  if (schema.const !== undefined && !isDeepStrictEqual(schema.const, value)) {
    errors.push(path + " must equal " + JSON.stringify(schema.const));
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof schema.minLength === "number" && length < schema.minLength) errors.push(path + " is shorter than " + schema.minLength);
    if (typeof schema.maxLength === "number" && length > schema.maxLength) errors.push(path + " is longer than " + schema.maxLength);
    if (typeof schema.pattern === "string") {
      let matches = false;
      try { matches = new RegExp(schema.pattern, "u").test(value); } catch { /* an unusable pattern fails closed */ }
      if (!matches) errors.push(path + " does not match " + schema.pattern);
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) errors.push(path + " is below " + schema.minimum);
    if (typeof schema.maximum === "number" && value > schema.maximum) errors.push(path + " is above " + schema.maximum);
    // OpenAPI 3.0 writes exclusive bounds as booleans next to minimum and maximum.
    const low = schema.exclusiveMinimum === true ? schema.minimum : schema.exclusiveMinimum;
    const high = schema.exclusiveMaximum === true ? schema.maximum : schema.exclusiveMaximum;
    if (typeof low === "number" && value <= low) errors.push(path + " must be above " + low);
    if (typeof high === "number" && value >= high) errors.push(path + " must be below " + high);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push(path + " has fewer than " + schema.minItems + " items");
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) errors.push(path + " has more than " + schema.maxItems + " items");
    if (schema.uniqueItems === true && value.some((item, index) => value.findIndex((other) => isDeepStrictEqual(other, item)) !== index)) {
      errors.push(path + " has duplicate items");
    }
    if (isRecord(schema.items)) value.forEach((item, index) => check(schema.items as Record<string, unknown>, item, path + "[" + index + "]", errors));
  }
  if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    for (const name of Array.isArray(schema.required) ? schema.required as string[] : []) {
      if (!Object.hasOwn(value, name)) errors.push(path + "." + name + " is required");
    }
    for (const [name, item] of Object.entries(value)) {
      if (Object.hasOwn(properties, name)) check(properties[name] as Record<string, unknown>, item, path + "." + name, errors);
      else if (schema.additionalProperties === false) errors.push(path + "." + name + " is not allowed");
      else if (isRecord(schema.additionalProperties)) check(schema.additionalProperties, item, path + "." + name, errors);
    }
  }
}
