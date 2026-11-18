import { BaseSchema, type AsyncParseOutcome } from "../../core/BaseSchema"
import { Issue, isIssueArray } from "../../core/result"
import type { JsonSchema } from "../../core/schema.types"

type UnionToTuple<T> = T extends BaseSchema<infer U> ? U : never

/**
 * Schema for validating union types (value must match one of the schemas).
 *
 * @example
 * ```typescript
 * const schema = k.union([k.string(), k.number()])
 * schema.parse("hello") // "hello"
 * schema.parse(42) // 42
 * schema.parse(true) // throws - not string or number
 * ```
 */
export class UnionSchema<T extends BaseSchema<any>[]> extends BaseSchema<UnionToTuple<T[number]>> {
  private schemas: T
  private _lastMatchedSchema: BaseSchema<any> | null = null

  constructor(schemas: T) {
    super()
    this.schemas = schemas
    if (schemas.length === 0) {
      throw new Error("Union schema requires at least one schema")
    }
  }

  _parse(input: unknown, path: Issue["path"]): Issue[] | UnionToTuple<T[number]> {
    const allIssues: Issue[][] = []

    // Try each schema in order
    for (const schema of this.schemas) {
      const result = schema._parse(input, path)

      // Check if result is NOT an array of Issues (i.e., it's valid data)
      if (!isIssueArray(result)) {
        this._lastMatchedSchema = schema
        return result as UnionToTuple<T[number]>
      }

      allIssues.push(result as Issue[])
    }

    // None matched - surface why each branch failed instead of a generic message
    const perBranch = allIssues
      .map((branchIssues, i) => {
        const details = branchIssues
          .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
          .join(", ")
        return `option ${i + 1}: ${details}`
      })
      .join(" | ")

    return [{
      path,
      message: `Value does not match any of the union schemas (${perBranch})`,
    }]
  }

  /**
   * `anyOf` (not `oneOf`): the union picks the first branch that matches, so a
   * value matching several branches is still valid.
   */
  toJsonSchema(): JsonSchema {
    return {
      ...this._jsonSchema,
      anyOf: this.schemas.map((s) => s.toJsonSchema()),
    }
  }

  /** k.union([k.string(), k.undefined()]) accepts a missing value. */
  override isOptional(): boolean {
    return this.schemas.some((s) => s.isOptional())
  }

  protected _clone(): UnionSchema<T> {
    const cloned = new UnionSchema([...this.schemas] as T)
    cloned._asyncValidators = [...this._asyncValidators]
    cloned._jsonSchema = { ...this._jsonSchema }
    return cloned
  }

  /**
   * Picks the first branch that parses synchronously (same rule as _parse)
   * and runs that branch's async checks on the raw input. Stateless: the
   * old `_lastMatchedSchema` field was shared between concurrent parses.
   */
  override async _parseAsyncInternal(
    input: unknown,
    path: Issue["path"],
  ): Promise<AsyncParseOutcome<UnionToTuple<T[number]>>> {
    for (const schema of this.schemas) {
      if (isIssueArray(schema._parse(input, path))) continue
      const branch = await schema._parseAsyncInternal(input, path)
      if (!branch.ok) return branch
      const value = branch.value as UnionToTuple<T[number]>
      const issues = await this._runAsyncValidators(value, path)
      return issues.length > 0 ? { ok: false, issues } : { ok: true, value }
    }
    return { ok: false, issues: this._parse(input, path) as Issue[] }
  }

  protected async _parseAsyncNested(value: UnionToTuple<T[number]>, path: Issue["path"]): Promise<Issue[]> {
    if (this._lastMatchedSchema) {
      const schema = this._lastMatchedSchema
      this._lastMatchedSchema = null
      if (schema._asyncValidators.length > 0 ||
          typeof (schema as any)._parseAsyncNested === 'function') {
        const asyncResult = await schema.safeParseAsync(value)
        if (!asyncResult.success) {
          return asyncResult.issues || []
        }
      }
    }
    return []
  }

  protected _hasAsyncValidationNested(): boolean {
    return this.schemas.some((schema) => schema.hasAsyncValidation())
  }
}
