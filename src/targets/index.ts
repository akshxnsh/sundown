import type { TargetAdapter } from "./adapter.ts";
import { goAdapter } from "./go.ts";
import { typescriptAdapter } from "./typescript.ts";

export type { TargetAdapter } from "./adapter.ts";
export { goAdapter } from "./go.ts";
export { typescriptAdapter } from "./typescript.ts";

const ADAPTERS: Record<string, TargetAdapter> = { go: goAdapter, typescript: typescriptAdapter };

export const adapterNames = (): string[] => Object.keys(ADAPTERS);

export function getAdapter(name: string): TargetAdapter {
  const a = Object.hasOwn(ADAPTERS, name) ? ADAPTERS[name] : undefined;
  if (!a) throw new Error(`unknown adapter ${JSON.stringify(name)}; known: ${adapterNames().join(", ")}`);
  return a;
}
