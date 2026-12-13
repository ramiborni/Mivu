import { expect, test } from "bun:test";
import { validateBody } from "../src/body-schema";

const issue = {
  type: "object",
  required: ["title"],
  additionalProperties: false,
  properties: {
    title: { type: "string", minLength: 1, maxLength: 20 },
    labels: { type: "array", maxItems: 2, uniqueItems: true, items: { type: "string", pattern: "^[a-z]+$" } },
    milestone: { type: ["integer", "null"], minimum: 1 },
    state: { enum: ["open", "closed"] },
    weight: { type: "number", exclusiveMaximum: 10 },
    kind: { const: "issue" },
  },
};

test("a body that matches the schema has no errors", () => {
  expect(validateBody(issue, { title: "Stale", labels: ["bug"], milestone: null, state: "open", weight: 2.5, kind: "issue" })).toEqual([]);
});

test("each failing keyword is reported with its JSON path", () => {
  expect(validateBody(issue, {
    labels: ["Bug", "Bug", "x"], milestone: 0, state: "merged", weight: 10, kind: "pr", extra: true,
  })).toEqual([
    "$.title is required",
    "$.labels has more than 2 items",
    "$.labels has duplicate items",
    "$.labels[0] does not match ^[a-z]+$",
    "$.labels[1] does not match ^[a-z]+$",
    "$.milestone is below 1",
    "$.state is not one of the allowed values",
    "$.weight must be below 10",
    "$.kind must equal \"issue\"",
    "$.extra is not allowed",
  ]);
});

test("types are strict: an integer is not a string and a fraction is not an integer", () => {
  expect(validateBody(issue, { title: 5, milestone: 1.5 })).toEqual(["$.title must be string", "$.milestone must be integer or null"]);
  expect(validateBody({ type: "object" }, [])).toEqual(["$ must be object"]);
});

test("a schema for additional properties checks every extra key", () => {
  expect(validateBody({ type: "object", additionalProperties: { type: "integer" } }, { a: 1, b: "2" })).toEqual(["$.b must be integer"]);
});

test("no body schema means no body may be sent", () => {
  expect(validateBody(undefined, undefined)).toEqual([]);
  expect(validateBody(undefined, { title: "x" })).toEqual(["$ must be absent: the operation takes no body"]);
  expect(validateBody(issue, undefined)).toEqual(["$ is required"]);
});
