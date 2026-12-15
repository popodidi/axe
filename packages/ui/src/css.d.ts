// CSS Modules for this package's own typecheck (apps get theirs from their
// framework, e.g. next-env.d.ts).
declare module "*.module.css" {
  const classes: Readonly<Record<string, string>>;
  export default classes;
}
