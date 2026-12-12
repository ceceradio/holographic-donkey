// The husk files are imported `with { type: "text" }`, so Bun embeds their
// source in the binary as a string.
declare module "*.mjs" {
  const text: string;
  export default text;
}
declare module "*.sh" {
  const text: string;
  export default text;
}
declare module "*.service" {
  const text: string;
  export default text;
}
declare module "*.socket" {
  const text: string;
  export default text;
}
