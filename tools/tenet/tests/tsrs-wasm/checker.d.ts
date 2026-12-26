declare module '*.wasm' {
  const checker: WebAssembly.Module;
  export default checker;
}
