declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}

// Wrangler imports a font as a Data module: its bytes (see "rules" in wrangler.jsonc).
declare module "*.woff2" {
  const data: ArrayBuffer;
  export default data;
}
