/**
 * Ambient module declarations for Bun `with { type: "file" }` asset imports in
 * `src/release-entry.ts`. TypeScript 7.1 uses `bun-types/ts7.1/import-attributes.d.ts`,
 * while TypeScript 5.x (e.g. VS Code's built-in TS server) resolves these declarations.
 */
declare module "*/dist/openscribe-inputd" {
  const path: string;
  export default path;
}

declare module "*.gjs" {
  const path: string;
  export default path;
}

declare module "*.svg" {
  const path: string;
  export default path;
}

declare module "*.css" {
  const path: string;
  export default path;
}

declare module "*.sh" {
  const path: string;
  export default path;
}
