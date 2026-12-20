/* oxlint-disable no-unused-vars */

import type { Simplify, UnionToIntersection } from "../kernel/types";
import { type TokenMode, TokenModes } from "../token";
import type {
  ContainerOptions,
  FactoryDefinitionOptions,
  Lifetime,
  Lifetimes,
  ScopedDefinitionOptions,
  SingletonDefinitionOptions,
} from "../types";
import type { ComposedModule } from "./composed-module";
import type { PublicModuleEntryName } from "./module-name-types";
import type { ModuleOverride } from "./module-override/module-override";

export type { PublicModuleEntryName, PublicModuleName } from "./module-name-types";

// ── type-level model ────────────────────────────────────────────────────────
// Each named definition contributes one Entry to its module's EntryMap. The
// map is phantom: it exists so resolvers, accessors, and cross-module imports
// are typed — the runtime works purely on internally minted tokens.

export type ComposedModuleName = string;

export type ModuleEntry<T, Mode extends TokenMode, EntryLifetime extends Lifetime> = {
  value: T;
  mode: Mode;
  lifetime: EntryLifetime;
};
export type ModuleEntryMap = Record<string, ModuleEntry<unknown, TokenMode, Lifetime>>;

// Mapped over the entry object itself (homomorphic), so each accessor keeps the
// entry key written at registration as its declaration: go-to-definition on an
// accessor lands on the registration line.
type ModuleEntriesOf<Entry, T, Mode extends TokenMode, EntryLifetime extends Lifetime> = {
  [EntryName in keyof Entry]: ModuleEntry<T, Mode, EntryLifetime>;
};

// Distribute over unions because keyof alone sees only the shared keys.
type AllEntryNames<Entry> = Entry extends unknown ? keyof Entry : never;
type EntryProvidersOf<Entry> = Entry extends unknown ? Entry[keyof Entry] : never;

// A string index signature would give the module accessors for every name.
type HasSeveralKeys<Key, AllKeys = Key> = string extends Key
  ? true
  : [Key] extends [never]
    ? false
    : Key extends unknown
      ? [AllKeys] extends [Key]
        ? false
        : true
      : never;

type IsPublicEntryName<Key> = Key extends string
  ? [PublicModuleEntryName<Key>] extends [never]
    ? false
    : true
  : false;

// Checks each key on its own: the constraint must not look at the entry
// object's other keys, or TypeScript stops typing the provider's resolver.
type EntryProviders<Entry, Provider> = {
  [EntryName in keyof Entry]-?: IsPublicEntryName<EntryName> extends true
    ? Provider & CheckedProvider<Entry[EntryName], Entry>
    : never;
};

// Functions can have a single enumerable key, but the runtime requires an
// object. Distribute so one callable member invalidates the entire union.
type NonRegistrationObject = ((...args: never[]) => unknown) | (abstract new (...args: never[]) => unknown);
type RequireEntryObject<Entry> = true extends (Entry extends NonRegistrationObject ? true : false) ? never : unknown;

// A value typed as object hides its keys and cannot satisfy the index signature.
type Registration<Entry> = Entry & ([keyof Entry] extends [never] ? Record<string, unknown> : unknown);

// TypeScript infers the last overload's return type even if the resolver
// selects another one. Prepend a marker and inspect the last two signatures.
// Only a single call signature leaves the marker in the penultimate position.
// This avoids traversing resolver types and ignores mock properties and constructors.
declare const signatureMarker: unique symbol;

type IsSignatureMarker<Result> = unknown extends Result
  ? false
  : [Result, typeof signatureMarker] extends [typeof signatureMarker, Result]
    ? true
    : false;

// Providers run with the registration as their receiver. An explicit
// this: void opts out of using that receiver.
type ProviderIssue<Provider, Entry> = Provider extends unknown
  ? ((...args: never[]) => typeof signatureMarker) & Provider extends {
      (...args: never[]): infer Previous;
      (this: infer Receiver, ...args: never[]): unknown;
    }
    ? IsSignatureMarker<Previous> extends true
      ? [Entry] extends [Receiver]
        ? never
        : [Receiver, void] extends [void, Receiver]
          ? never
          : "receiver"
      : "overload"
    : never
  : never;

type CheckedProvider<Provider, Entry, Issue = ProviderIssue<Provider, Entry>> = "overload" extends Issue
  ? { readonly "Wrap overloaded providers in an arrow function": never }
  : "receiver" extends Issue
    ? { readonly "The provider's this type must accept the registration object": never }
    : unknown;

// Check the whole object in the rest parameter so resolvers stay contextually
// typed. A keyless {} accepts strings, while the builder's initial object
// constraint excludes them until the provider and its options are inferred.
type OptionsForOneEntry<Entry, Options> =
  HasSeveralKeys<AllEntryNames<Entry>> extends true
    ? [registerExactlyOneEntryPerCall: never]
    : [keyof Entry] extends [never]
      ? string extends Entry
        ? [registerExactlyOneEntryPerCall: never]
        : [options?: object]
      : [options?: Options];

// The builder also checks this return type against the call with the actual
// resolver. A stored generic provider can otherwise infer an unusable never[].
type ProvidedValueOf<Entry> = Entry[keyof Entry] extends (...args: never[]) => infer T ? T : never;

// Keep T from Promise<T> in the entry map. A generic replacement can return
// Promise<T> even when TypeScript cannot yet reduce Awaited<T>.
type AsyncProvidedValueOf<Entry> = Entry[keyof Entry] extends (...args: never[]) => Promise<infer T> ? T : never;
type AsyncOverrideResult<T> = Promise<T | Awaited<T>>;

type DefinitionOptionsByLifetime<T> = {
  [Lifetimes.Singleton]: SingletonDefinitionOptions<T>;
  [Lifetimes.Scoped]: ScopedDefinitionOptions<T>;
  [Lifetimes.Factory]: FactoryDefinitionOptions<T>;
};

// ── type-level accessors ─────────────────────────────────────────────────────
// @ts-ignore
type EntryNamesOf<ModuleEntries extends ModuleEntryMap> = keyof ModuleEntries;
type SyncEntryNamesOf<ModuleEntries extends ModuleEntryMap> = {
  [K in keyof ModuleEntries]: ModuleEntries[K] extends ModuleEntry<unknown, typeof TokenModes.Sync, Lifetime>
    ? K
    : never;
}[keyof ModuleEntries];
type AsyncEntryNamesOf<ModuleEntries extends ModuleEntryMap> = {
  [K in keyof ModuleEntries]: ModuleEntries[K] extends ModuleEntry<unknown, typeof TokenModes.Async, Lifetime>
    ? K
    : never;
}[keyof ModuleEntries];

export type EntryValueOf<ModuleEntries extends ModuleEntryMap, EntryName extends keyof ModuleEntries> =
  ModuleEntries[EntryName] extends ModuleEntry<infer T, TokenMode, Lifetime> ? T : never;

type OverrideOptionsOf<ModuleEntries extends ModuleEntryMap, EntryName extends keyof ModuleEntries> =
  ModuleEntries[EntryName] extends ModuleEntry<infer T, infer Mode, infer EntryLifetime>
    ? DefinitionOptionsByLifetime<Mode extends typeof TokenModes.Async ? Awaited<T> : T>[EntryLifetime]
    : never;

export type UsedModules = readonly ComposedModule<ComposedModuleName, ModuleEntryMap>[];

// ── accessors ──────────────────────────────────────────────────────────────
export type ModuleAccessorsOf<ModuleEntries extends ModuleEntryMap> = Simplify<
  SyncModuleAccessorsOf<ModuleEntries> & AsyncModuleAccessorsOf<ModuleEntries>
>;

// Filtered through Pick, not a mapped type over the filtered key union: only a
// mapping over an object's own keys carries each entry's declaration through.
type SyncModuleAccessorsOf<ModuleEntries extends ModuleEntryMap> = {
  readonly [EntryName in keyof Pick<ModuleEntries, SyncEntryNamesOf<ModuleEntries>>]: () => EntryValueOf<
    ModuleEntries,
    EntryName
  >;
};

type AsyncModuleAccessorsOf<ModuleEntries extends ModuleEntryMap> = {
  readonly [EntryName in keyof Pick<ModuleEntries, AsyncEntryNamesOf<ModuleEntries>>]: () => Promise<
    Awaited<EntryValueOf<ModuleEntries, EntryName>>
  >;
};

// ── namespaces ─────────────────────────────────────────────────────────────
type NamespaceOf<Module> =
  Module extends ComposedModule<infer ModuleName, infer ModuleEntries>
    ? { readonly [K in ModuleName]: ModuleAccessorsOf<ModuleEntries> }
    : never;

type SyncNamespaceOf<Module> =
  Module extends ComposedModule<infer ModuleName, infer ModuleEntries>
    ? { readonly [K in ModuleName]: SyncModuleAccessorsOf<ModuleEntries> }
    : never;

type AsyncNamespaceOf<Module> =
  Module extends ComposedModule<infer ModuleName, infer ModuleEntries>
    ? { readonly [K in ModuleName]: AsyncModuleAccessorsOf<ModuleEntries> }
    : never;

// ── import namespaces ───────────────────────────────────────────────────────
type ImportNamespaces<Uses extends UsedModules> = Uses extends readonly []
  ? {}
  : UnionToIntersection<NamespaceOf<Uses[number]>>;

type SyncImportNamespaces<Uses extends UsedModules> = Uses extends readonly []
  ? {}
  : UnionToIntersection<SyncNamespaceOf<Uses[number]>>;

// @ts-ignore
type AsyncImportNamespaces<Uses extends UsedModules> = Uses extends readonly []
  ? {}
  : UnionToIntersection<AsyncNamespaceOf<Uses[number]>>;

// ── builder ─────────────────────────────────────────────────────────────────

// The resolver is namespaces all the way down: imported modules under their
// names, and the module's own earlier entries under ITS name — one uniform
// call shape, identical to the container view.
export type SyncProviderResolver<
  ModuleName extends ComposedModuleName,
  Uses extends UsedModules,
  ModuleEntries extends ModuleEntryMap,
> = SyncImportNamespaces<Uses> & { readonly [K in ModuleName]: SyncModuleAccessorsOf<ModuleEntries> };

export type AsyncProviderResolver<
  ModuleName extends ComposedModuleName,
  Uses extends UsedModules,
  ModuleEntries extends ModuleEntryMap,
> = ImportNamespaces<Uses> & { readonly [K in ModuleName]: ModuleAccessorsOf<ModuleEntries> };

// During contextual typing the entry key may still be unknown. ThisType<object>
// keeps the temporary string index signature out of an inline method's this.
type SyncRegistration<Entry, Resolver> = object &
  ThisType<object> &
  EntryProviders<Entry, (resolver: Resolver) => ProvidedValueOf<Entry>>;
type AsyncRegistration<Entry, Resolver> = object &
  ThisType<object> &
  EntryProviders<Entry, (resolver: Resolver) => Promise<unknown> & ProvidedValueOf<Entry>>;

export interface ComposedModuleBuilder<
  ModuleName extends ComposedModuleName,
  Uses extends UsedModules,
  ModuleEntries extends ModuleEntryMap,
> {
  single<Entry extends SyncRegistration<Entry, SyncProviderResolver<ModuleName, Uses, ModuleEntries>>>(
    entry: RequireEntryObject<Entry> & Registration<Entry>,
    ...registerExactlyOneEntryPerCall: OptionsForOneEntry<Entry, SingletonDefinitionOptions<ProvidedValueOf<Entry>>>
  ): ComposedModuleBuilder<
    ModuleName,
    Uses,
    ModuleEntries & ModuleEntriesOf<Entry, ProvidedValueOf<Entry>, typeof TokenModes.Sync, typeof Lifetimes.Singleton>
  >;

  singleAsync<Entry extends AsyncRegistration<Entry, AsyncProviderResolver<ModuleName, Uses, ModuleEntries>>>(
    entry: RequireEntryObject<Entry> & Registration<Entry>,
    ...registerExactlyOneEntryPerCall: OptionsForOneEntry<
      Entry,
      SingletonDefinitionOptions<Awaited<AsyncProvidedValueOf<Entry>>>
    >
  ): ComposedModuleBuilder<
    ModuleName,
    Uses,
    ModuleEntries &
      ModuleEntriesOf<Entry, AsyncProvidedValueOf<Entry>, typeof TokenModes.Async, typeof Lifetimes.Singleton>
  >;

  factory<Entry extends SyncRegistration<Entry, SyncProviderResolver<ModuleName, Uses, ModuleEntries>>>(
    entry: RequireEntryObject<Entry> & Registration<Entry>,
    ...registerExactlyOneEntryPerCall: OptionsForOneEntry<Entry, FactoryDefinitionOptions<ProvidedValueOf<Entry>>>
  ): ComposedModuleBuilder<
    ModuleName,
    Uses,
    ModuleEntries & ModuleEntriesOf<Entry, ProvidedValueOf<Entry>, typeof TokenModes.Sync, typeof Lifetimes.Factory>
  >;

  factoryAsync<Entry extends AsyncRegistration<Entry, AsyncProviderResolver<ModuleName, Uses, ModuleEntries>>>(
    entry: RequireEntryObject<Entry> & Registration<Entry>,
    ...registerExactlyOneEntryPerCall: OptionsForOneEntry<
      Entry,
      FactoryDefinitionOptions<Awaited<AsyncProvidedValueOf<Entry>>>
    >
  ): ComposedModuleBuilder<
    ModuleName,
    Uses,
    ModuleEntries &
      ModuleEntriesOf<Entry, AsyncProvidedValueOf<Entry>, typeof TokenModes.Async, typeof Lifetimes.Factory>
  >;

  scoped<Entry extends SyncRegistration<Entry, SyncProviderResolver<ModuleName, Uses, ModuleEntries>>>(
    entry: RequireEntryObject<Entry> & Registration<Entry>,
    ...registerExactlyOneEntryPerCall: OptionsForOneEntry<Entry, ScopedDefinitionOptions<ProvidedValueOf<Entry>>>
  ): ComposedModuleBuilder<
    ModuleName,
    Uses,
    ModuleEntries & ModuleEntriesOf<Entry, ProvidedValueOf<Entry>, typeof TokenModes.Sync, typeof Lifetimes.Scoped>
  >;

  scopedAsync<Entry extends AsyncRegistration<Entry, AsyncProviderResolver<ModuleName, Uses, ModuleEntries>>>(
    entry: RequireEntryObject<Entry> & Registration<Entry>,
    ...registerExactlyOneEntryPerCall: OptionsForOneEntry<
      Entry,
      ScopedDefinitionOptions<Awaited<AsyncProvidedValueOf<Entry>>>
    >
  ): ComposedModuleBuilder<
    ModuleName,
    Uses,
    ModuleEntries &
      ModuleEntriesOf<Entry, AsyncProvidedValueOf<Entry>, typeof TokenModes.Async, typeof Lifetimes.Scoped>
  >;
}

// Only the initial, keyless inference pass needs a union over the module's keys.
type RequireOverrideKey<Entry, Key extends PropertyKey> = [keyof Entry] extends [never]
  ? Key extends unknown
    ? Record<Key, unknown>
    : never
  : unknown;

// Only unknown means inference is incomplete. An any provider still needs
// the original entry's options, and keyof any distinguishes it from unknown.
type IsUnknown<Provider> = unknown extends Provider ? ([keyof Provider] extends [never] ? true : false) : false;

type OptionsForOverride<Entry, Options> =
  IsUnknown<EntryProvidersOf<Entry>> extends true ? [options?: object] : OptionsForOneEntry<Entry, Options>;

type SyncOverrideEntry<Entry, ModuleName extends ComposedModuleName, ModuleEntries extends ModuleEntryMap> = {
  [EntryName in keyof Entry]-?: CheckedProvider<Entry[EntryName], Entry> &
    (EntryName extends SyncEntryNamesOf<ModuleEntries>
      ? (
          resolver: SyncProviderResolver<ModuleName, readonly [], Omit<ModuleEntries, EntryName>>,
        ) => EntryValueOf<ModuleEntries, EntryName>
      : never);
};

type AsyncOverrideEntry<Entry, ModuleName extends ComposedModuleName, ModuleEntries extends ModuleEntryMap> = {
  [EntryName in keyof Entry]-?: CheckedProvider<Entry[EntryName], Entry> &
    (EntryName extends AsyncEntryNamesOf<ModuleEntries>
      ? (
          resolver: AsyncProviderResolver<ModuleName, readonly [], Omit<ModuleEntries, EntryName>>,
        ) => AsyncOverrideResult<EntryValueOf<ModuleEntries, EntryName>>
      : never);
};

// Mapping optional keys over ModuleEntries alone preserves resolver inference,
// override key completions and navigation to the original registration.
/** Override providers can resolve the module's other entries. The resolver's
 *  type omits the entry being replaced and the module's imports. */
export interface OverrideBuilder<ModuleName extends ComposedModuleName, ModuleEntries extends ModuleEntryMap> {
  with<
    Entry extends RequireOverrideKey<Entry, SyncEntryNamesOf<ModuleEntries>> &
      SyncOverrideEntry<Entry, ModuleName, ModuleEntries>,
  >(
    entry: RequireEntryObject<Entry> &
      Entry & { readonly [EntryName in keyof Pick<ModuleEntries, SyncEntryNamesOf<ModuleEntries>>]?: unknown },
    ...registerExactlyOneEntryPerCall: OptionsForOverride<
      Entry,
      OverrideOptionsOf<ModuleEntries, keyof Entry & keyof ModuleEntries>
    >
  ): OverrideBuilder<ModuleName, ModuleEntries>;
  withAsync<
    Entry extends RequireOverrideKey<Entry, AsyncEntryNamesOf<ModuleEntries>> &
      AsyncOverrideEntry<Entry, ModuleName, ModuleEntries>,
  >(
    entry: RequireEntryObject<Entry> &
      Entry & { readonly [EntryName in keyof Pick<ModuleEntries, AsyncEntryNamesOf<ModuleEntries>>]?: unknown },
    ...registerExactlyOneEntryPerCall: OptionsForOverride<
      Entry,
      OverrideOptionsOf<ModuleEntries, keyof Entry & keyof ModuleEntries>
    >
  ): OverrideBuilder<ModuleName, ModuleEntries>;
}

/** What createContainer accepts: modules (exposed as namespaces) and module
 *  overrides (rewire only), mixed in one list. */
export type ContainerPart = ComposedModule<ComposedModuleName, ModuleEntryMap> | ModuleOverride<ComposedModuleName>;

/** Input to createContainer: the modules/overrides to compose, plus optional
 *  root ContainerOptions (e.g. onDisposeError). Scopes inherit these options. */
export interface ContainerConfig<Parts extends readonly ContainerPart[]> {
  readonly parts: Parts;
  readonly options?: ContainerOptions;
}

export type Namespaces<Parts extends readonly ContainerPart[]> = UnionToIntersection<NamespaceOf<Parts[number]>>;

/** No-arg: a child scope view you dispose() yourself. Callback: the scope is
 *  created, handed to the work, and ALWAYS disposed afterwards (the engine's
 *  withScope semantics — body errors preserved, both-fail aggregated). */
export interface ScopeMethod<Parts extends readonly ContainerPart[]> {
  (): ScopeView<Parts>;
  <T>(work: (view: ScopeView<Parts>) => T | Promise<T>): Promise<T>;
}

export type ContainerView<Parts extends readonly ContainerPart[]> = Simplify<
  Namespaces<Parts> & {
    scope: ScopeMethod<Parts>;
    start(): Promise<void>;
    dispose(): Promise<void>;
  }
>;

export type ScopeView<Parts extends readonly ContainerPart[]> = Simplify<
  Namespaces<Parts> & {
    /** Scopes nest: a request scope can open transaction sub-scopes. */
    scope: ScopeMethod<Parts>;
    dispose(): Promise<void>;
  }
>;
