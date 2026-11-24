/** wasm-bindgen glue for ternlight-mini-cn (vendored from pkg-bundler/tern_engine_bg.js). */

export function config_summary(): string;
export function embed(text: string): Float32Array;
export function embed_document(text: string): Float32Array;
export function embed_query(text: string): Float32Array;
export function tokenize(text: string): Uint32Array;
export function tokenize_document(text: string): Uint32Array;
export function tokenize_query(text: string): Uint32Array;
/** Inject the instantiated wasm exports. Must be called before any embed call. */
export function __wbg_set_wasm(val: WebAssembly.Exports): void;
