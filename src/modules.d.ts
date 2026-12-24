declare module "*?text" {
  const text: string;
  export default text;
}
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
declare module "cloudflare:workers" {
  export abstract class DurableObject<Env> {
    constructor(ctx: any, env: Env);
    protected ctx: any;
    protected env: Env;
  }
}
