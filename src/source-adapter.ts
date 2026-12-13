/**
 * The source adapter seam. Every way Mivu learns about a host's operations (an OpenAPI or Swagger file, a hand-written
 * YAML description, later an Odoo-like RPC host) sits behind `SourceAdapter`. The rest of Mivu, meaning `mivu init`,
 * contract sync, the binding registry and `mivu tool call`, sees only the `Candidate` operations an adapter proposes and the
 * `ContractApproval` it describes for an approved one. It never looks inside the source document.
 *
 * Writes: a `Candidate` carries any HTTP method and an `effect` of "read" or "write", so an adapter already proposes
 * POST, PUT, PATCH and DELETE operations. Today they come back ineligible. Write support adds fields to `Candidate`
 * (for example a JSON request body schema and a risk level) and widens `ContractApproval.binding.method`, without
 * changing this interface's shape.
 */
import type { ContractApproval } from "./binding-registry";
import { ToolError, type QueryParameter, type QueryType } from "./http-tool";
import { openApiAdapter } from "./sources/openapi";
import { yamlDescriptionAdapter } from "./sources/yaml-description";

export type Environment = { baseUrlEnv: string; bearerTokenEnv: string };
export type SwaggerAuthentication = { alternatives: string[][]; bearerChoices: string[]; mappedBearer?: string };
export type Property = { type: QueryType; pattern?: string; enum?: (string | number | boolean)[]; description?: string };
export type InputSchema = {
  type: "object";
  properties: Record<string, Property>;
  required: string[];
  additionalProperties: false;
};

/** One operation an adapter proposes for review. Only an eligible candidate can be approved. */
export type Candidate = {
  operationId: string | null;
  /** Upper-case HTTP method. */
  method: string;
  path: string;
  effect: "read" | "write";
  /** Where the operation is in the source document, as a JSON pointer. */
  evidence: string;
  inputSchema: InputSchema | null;
  query?: QueryParameter[];
  description?: string;
  eligible: boolean;
  /** Why the candidate is ineligible, or null when it is eligible. */
  reason: string | null;
  authentication?: SwaggerAuthentication;
};

/** A source file read from inside the project root, with the adapter that understands it. */
export type SourceContract = {
  adapter: SourceAdapter;
  document: unknown;
  source: { path: string; sha256: string };
};

export interface SourceAdapter {
  readonly kind: "openapi" | "yaml-description";
  /** Parses the file's text. Throws a ToolError naming the source format when it is unreadable. */
  parse(content: string): unknown;
  /**
   * Proposes every operation in the document, eligible or not, in document order. Must be deterministic: proposals are
   * re-run at approval time and compared with what the reviewer saw. `mappings` confirms bearer schemes by operation ID.
   */
  discover(document: unknown, mappings?: ReadonlyMap<string, string>): Candidate[];
  /** Describes the binding and auth evidence recorded when the reviewer approves an eligible candidate. */
  describeApproval(contract: SourceContract, candidate: Candidate, environment: Environment, mappedBearer?: string | null): ContractApproval;
}

/** Chooses the adapter by file extension: .yaml and .yml are YAML descriptions, everything else is OpenAPI JSON. */
export function adapterFor(path: string): SourceAdapter {
  return /\.ya?ml$/i.test(path) ? yamlDescriptionAdapter : openApiAdapter;
}

export function shortText(value: unknown) {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 300) : undefined;
}

export function invalidDescription(message: string): never {
  throw new ToolError("invalid_description", message);
}
