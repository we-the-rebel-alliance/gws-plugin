import type { MethodHandler } from "@we-the-rebel-alliance/plugin-contract/register"
import type { Runtime } from "../provider/index.js"
import { throwRefusal } from "./errors.js"
import { SCHEMA_INPUT, SCHEMA_OUTPUT } from "./schemas.js"

/** `schema`: live gwscli help, flags, scopes and output schema for one operation. */
export function schemaHandler(runtime: Runtime): MethodHandler {
  return {
    description:
      "Inspect one gwscli operation at runtime: its flags and types, required flags, scopes, --help text and --schema output. Call this before read or plan when unsure of a flag.",
    input: SCHEMA_INPUT,
    output: SCHEMA_OUTPUT,
    async run(input, call) {
      try {
        const operation = String((input as Record<string, unknown>)["operation"] ?? "")
        const answer = await runtime.schema(call.account, operation, {
          signal: call.signal,
          progress: (update) => void call.progress(update as unknown as Record<string, unknown>),
        })
        return {
          ...answer,
          flags: Object.entries(answer.flags).map(([name, spec]) => ({
            name,
            type: spec.type,
            ...(spec.required === true ? { required: true } : {}),
          })),
        }
      } catch (error) {
        return throwRefusal(error, "schema")
      }
    },
  }
}
