import { DuplicateEntryNameError, InvalidModuleUseError } from "../errors";
import type { Simplify } from "../kernel/types";
import { type AsyncToken, createAsyncToken, createSyncToken, type Token, TokenModes } from "../token";
import type { FactoryDefinitionOptions, Lifetime, ScopedDefinitionOptions, SingletonDefinitionOptions } from "../types";
import { assertEntryName } from "../validations/name-validations";
import type {
  AsyncProviderResolver,
  ComposedModuleName,
  EntryValueOf,
  ModuleEntryMap,
  SyncProviderResolver,
} from "./types";

export type ModuleEntryName = string;

type ResolverNamespacesValue = Record<ComposedModuleName, unknown>;

export type SyncModuleEntryProvider<
  ModuleName extends ComposedModuleName,
  ModuleEntries extends ModuleEntryMap,
  EntryName extends ModuleEntryName,
> = (
  resolver: SyncProviderResolver<ModuleName, readonly [], Omit<ModuleEntries, EntryName>>,
) => EntryValueOf<ModuleEntries, EntryName>;

export type AsyncModuleEntryProvider<
  ModuleName extends ComposedModuleName,
  ModuleEntries extends ModuleEntryMap,
  EntryName extends ModuleEntryName,
> = (
  resolver: AsyncProviderResolver<ModuleName, readonly [], Omit<ModuleEntries, EntryName>>,
) => Promise<EntryValueOf<ModuleEntries, EntryName>>;

export type ErasedDefinitionOptions = SingletonDefinitionOptions<unknown> &
  ScopedDefinitionOptions<unknown> &
  FactoryDefinitionOptions<unknown>;

type BaseModuleEntryDefinition = {
  entryName: ModuleEntryName;
  lifetime: Lifetime;
  options: ErasedDefinitionOptions | undefined;
};

type ErasedSyncProvider = {
  mode: typeof TokenModes.Sync;
  provider: (resolverNamespaces: ResolverNamespacesValue) => unknown;
};
type ErasedAsyncProvider = {
  mode: typeof TokenModes.Async;
  provider: (resolverNamespaces: ResolverNamespacesValue) => Promise<unknown>;
};

/** The composed-module builder's one intentional type-erasure seam. Entry and
 *  override providers are authored against rich namespace-resolver types
 *  (SyncProviderResolver / AsyncProviderResolver) but are stored and invoked
 *  type-erased: the engine calls them with the runtime namespaces object. The
 *  rich public surface they erase from is pinned by the positive expectTypeOf
 *  assertions in test/runs/types.test.ts — those tests, not the compiler, are
 *  what catch a regression at this boundary. Each helper's generic parameter
 *  accepts only a real provider — keeping call sites cast-free and the signature
 *  self-documenting — but the single `as` in the body is the actual erasure;
 *  the generics decorate the input, they do not make the cast checked. */
export function eraseSyncEntryProvider<
  ModuleName extends ComposedModuleName,
  ModuleEntries extends ModuleEntryMap,
  EntryName extends ModuleEntryName,
>(
  syncModuleEntryProvider: SyncModuleEntryProvider<ModuleName, ModuleEntries, EntryName>,
): (resolverNamespaces: ResolverNamespacesValue) => unknown {
  return syncModuleEntryProvider as (resolverNamespaces: ResolverNamespacesValue) => unknown;
}

export function eraseAsyncEntryProvider<
  ModuleName extends ComposedModuleName,
  ModuleEntries extends ModuleEntryMap,
  EntryName extends ModuleEntryName,
>(
  asyncModuleEntryProvider: AsyncModuleEntryProvider<ModuleName, ModuleEntries, EntryName>,
): (resolverNamespaces: ResolverNamespacesValue) => Promise<unknown> {
  return asyncModuleEntryProvider as (resolverNamespaces: ResolverNamespacesValue) => Promise<unknown>;
}

export type ModuleEntryDefinition =
  | Simplify<BaseModuleEntryDefinition & ErasedSyncProvider>
  | Simplify<BaseModuleEntryDefinition & ErasedAsyncProvider>;

export type SyncModuleEntryDefinitionWithToken = Simplify<
  BaseModuleEntryDefinition & ErasedSyncProvider & { token: Token<unknown> }
>;
export type AsyncModuleEntryDefinitionWithToken = Simplify<
  BaseModuleEntryDefinition & ErasedAsyncProvider & { token: AsyncToken<unknown> }
>;
export type ModuleEntryDefinitionWithToken = SyncModuleEntryDefinitionWithToken | AsyncModuleEntryDefinitionWithToken;

export class ModuleEntryDefinitions {
  readonly #definitionsByEntryName = new Map<ModuleEntryName, ModuleEntryDefinition>();
  readonly #moduleName: string;
  #sealed = false;

  constructor(moduleName: string) {
    this.#moduleName = moduleName;
  }

  assertOpen(): void {
    if (this.#sealed) {
      throw new InvalidModuleUseError(
        `Module '${this.#moduleName}' is already created; register its entries in the chain its setup returns.`,
      );
    }
  }

  register(definition: ModuleEntryDefinition): void {
    assertEntryName(definition.entryName, this.#moduleName);

    if (this.#definitionsByEntryName.has(definition.entryName)) {
      throw new DuplicateEntryNameError(definition.entryName, this.#moduleName);
    }

    this.#definitionsByEntryName.set(definition.entryName, definition);
  }

  seal(): void {
    this.#sealed = true;
  }

  registeredDefinitions(): IterableIterator<ModuleEntryDefinition> {
    return this.#definitionsByEntryName.values();
  }
}

// Binding preserves the call signature but drops properties on the original function.
type BoundProvider<Provider> = Provider extends (...args: infer Args) => infer Value ? (...args: Args) => Value : never;

// The types allow exactly one key; this backstops untyped callers, including a
// plain `{ __proto__: … }` key, which sets the prototype instead of adding one.
export function onlyEntryOf<Entry extends object>(
  entry: Entry,
  callDescription: string,
): [keyof Entry & ModuleEntryName, BoundProvider<Entry[keyof Entry & ModuleEntryName]>] {
  if (entry === null || typeof entry !== "object") {
    throw new InvalidModuleUseError(`${callDescription} requires a registration object.`);
  }
  const entryNames = Object.keys(entry);
  if (entryNames.length !== 1) {
    throw new InvalidModuleUseError(`${callDescription} must name exactly one entry; got ${entryNames.length}.`);
  }
  const entryName = entryNames[0]! as keyof Entry & ModuleEntryName;
  const provider = entry[entryName];
  if (typeof provider !== "function") {
    throw new InvalidModuleUseError(`${callDescription} requires a provider function for '${entryName}'.`);
  }
  // A callable can shadow its own bind method.
  return [entryName, Function.prototype.bind.call(provider, entry)];
}

export function bundleModuleEntryDefinitionWithToken(
  moduleName: string,
  entryDefinition: ModuleEntryDefinition,
): ModuleEntryDefinitionWithToken {
  const tokenDescription = `${moduleName}.${entryDefinition.entryName}`;
  switch (entryDefinition.mode) {
    case TokenModes.Sync:
      return { ...entryDefinition, token: createSyncToken<unknown>(tokenDescription) };
    case TokenModes.Async:
      return { ...entryDefinition, token: createAsyncToken<unknown>(tokenDescription) };

    /* v8 ignore next -- unreachable: ModuleEntryDefinition.mode is exhausted by TokenModes.Sync and TokenModes.Async. */
    default:
      throw new Error(`Invalid token mode for entry ${entryDefinition} in module ${moduleName}`);
  }
}
