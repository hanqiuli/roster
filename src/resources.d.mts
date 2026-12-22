export function pathsInToolInput(tool: string, input: unknown, cwd?: string): string[];
export function resourcesInCommand(command: string | string[]): string[];
export function toolResources(tool: string, input: unknown, cwd?: string): { files: string[]; keys: string[] };
