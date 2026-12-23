export type ExtractionOptions = { strict?: boolean };
export function isWriteTool(tool: string, input: unknown): boolean;
export function pathsInToolInput(
  tool: string,
  input: unknown,
  cwd?: string,
  options?: ExtractionOptions,
): string[];
export function resourcesInCommand(command: string | string[]): string[];
export type CommandChecks = { check?: string[]; trees?: string[] };
export function commandChecks(command: string | string[], cwd?: string): CommandChecks;
export function toolResources(
  tool: string,
  input: unknown,
  cwd?: string,
  options?: ExtractionOptions,
): { files: string[]; keys: string[] } & CommandChecks;
