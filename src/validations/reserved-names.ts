export const RESERVED_MODULE_NAMES = ["scope", "start", "dispose"] as const;
export type ReservedModuleName = (typeof RESERVED_MODULE_NAMES)[number];

export const RESERVED_ENTRY_NAMES = [
  "then", // A callable then would make the namespace a thenable.
  "__proto__", // A plain object literal sets the prototype instead of adding this key.
  // TypeScript uses the inherited Object signatures when typing these providers' resolvers.
  "toString",
  "toLocaleString",
  "valueOf",
  "constructor",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
] as const;
export type ReservedEntryName = (typeof RESERVED_ENTRY_NAMES)[number];
