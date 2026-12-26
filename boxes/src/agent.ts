import { type Box } from "./box.js";

/** One model-callable tool. Neither policy nor workspace identity is a model argument. */
export function agentTool(box: Box, tools?: string[]) {
  const names = tools?.slice();
  return {
    name: "run",
    description: box.manual(names),
    inputSchema: {
      type: "object",
      properties: { code: { type: "string", minLength: 1, maxLength: 1 << 20 } },
      required: ["code"],
      additionalProperties: false,
    } as const,
    async execute(input: unknown, signal?: AbortSignal) {
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        Object.keys(input).length !== 1 ||
        !Object.hasOwn(input, "code") ||
        !("code" in input) ||
        typeof input.code !== "string"
      )
        throw new TypeError("Expected only a code string");
      const { output } = await box.run(input.code, { tools: names, signal });
      return { output };
    },
  };
}
