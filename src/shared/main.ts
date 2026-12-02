import { pathToFileURL } from "node:url";

/**
 * ESM-safe replacement for `require.main === module`.
 */
export function isMainModule(
  moduleUrl: string,
  entryPoint: string | undefined = process.argv[1],
): boolean {
  return entryPoint !== undefined && moduleUrl === pathToFileURL(entryPoint).href;
}
