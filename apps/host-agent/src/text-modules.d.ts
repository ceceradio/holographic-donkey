// The husk scripts are imported `with { type: "text" }`, so Bun embeds their
// source in the binary as a string.
declare module "*.mjs" {
  const text: string;
  export default text;
}
