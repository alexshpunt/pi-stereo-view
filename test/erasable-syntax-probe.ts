// This file is typechecked, not executed. Removing erasableSyntaxOnly must fail typecheck.
export class ErasableSyntaxProbe {
  // @ts-expect-error Parameter properties cannot be stripped by Node.
  constructor(readonly value: string) {}
}
