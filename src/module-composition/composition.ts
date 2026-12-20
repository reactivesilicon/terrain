// Caveat, documented: the chain is the contract. Capturing `m` and registering
// imperatively (e.g. inside an if) registers at runtime but is invisible to the
// types; once setup returns, the builder is sealed and throws. Keep setup a
// single returned chain.

import { Container } from "../container/container";
import { InvalidModuleUseError } from "../errors";
import { createModule as createKernelModule } from "../module";
import { type AnyToken, TokenModes } from "../token";
import { type Definition, type Lifetime, Lifetimes } from "../types";
import { assertModuleName, assertNoNamespaceCollisions } from "../validations/name-validations";
import { type ComposedModule, createComposedModule } from "./composed-module";
import { buildContainerView } from "./container-views";
import { toKernelDefinition } from "./kernel-definition-transformer";
import {
  type AsyncModuleEntryProvider,
  bundleModuleEntryDefinitionWithToken,
  type ErasedDefinitionOptions,
  eraseAsyncEntryProvider,
  eraseSyncEntryProvider,
  ModuleEntryDefinitions,
  type ModuleEntryDefinitionWithToken,
  type ModuleEntryName,
  onlyEntryOf,
  type SyncModuleEntryProvider,
} from "./module-entry-definitions";
import {
  type ComposedModuleInternals,
  findOverrideInternals,
  type OverrideInternals,
  requireModuleInternals,
  storeModuleInternals,
} from "./module-internals";
import { buildNamespacePrototypes, createResolverNamespaceBuilder } from "./module-namespaces";
import {
  assertNoEntryReplacedTwice,
  buildModuleOverride,
  buildOverrideKernelModule,
} from "./module-override/build-module-overrides";
import type { ModuleOverride } from "./module-override/module-override";
import type {
  ComposedModuleBuilder,
  ComposedModuleName,
  ContainerConfig,
  ContainerPart,
  ContainerView,
  ModuleEntryMap,
  PublicModuleName,
  UsedModules,
} from "./types";
import { wiringOf } from "./wiring";

export * from "./types";
export type { ComposedModule } from "./composed-module";
export type { ModuleOverride } from "./module-override/module-override";

function makeBuilder<ModuleName extends ComposedModuleName, ModuleEntries extends ModuleEntryMap>(
  moduleName: string,
  moduleEntryDefinitions: ModuleEntryDefinitions,
): ComposedModuleBuilder<string, UsedModules, ModuleEntries> {
  const callDescription = `A builder call on module '${moduleName}'`;

  const addSync =
    (lifetime: Lifetime) =>
    (
      entry: Readonly<Record<ModuleEntryName, SyncModuleEntryProvider<ModuleName, ModuleEntries, ModuleEntryName>>>,
      options?: ErasedDefinitionOptions,
    ) => {
      moduleEntryDefinitions.assertOpen();
      const [entryName, provider] = onlyEntryOf(entry, callDescription);
      moduleEntryDefinitions.register({
        entryName: entryName,
        lifetime: lifetime,
        mode: TokenModes.Sync,
        provider: eraseSyncEntryProvider(provider),
        options: options,
      });
      return builder;
    };

  const addAsync =
    (lifetime: Lifetime) =>
    (
      entry: Readonly<Record<ModuleEntryName, AsyncModuleEntryProvider<ModuleName, ModuleEntries, ModuleEntryName>>>,
      options?: ErasedDefinitionOptions,
    ) => {
      moduleEntryDefinitions.assertOpen();
      const [entryName, provider] = onlyEntryOf(entry, callDescription);
      moduleEntryDefinitions.register({
        entryName: entryName,
        lifetime: lifetime,
        mode: TokenModes.Async,
        provider: eraseAsyncEntryProvider(provider),
        options: options,
      });
      return builder;
    };

  // Phantom-builder seam: a single runtime object cannot carry the type of a
  // fluent interface whose every method returns a type with one more entry
  // accumulated. This assertion is irreducible; the resulting public types are
  // pinned by test/runs/types.test.ts.
  const builder = {
    single: addSync(Lifetimes.Singleton),
    singleAsync: addAsync(Lifetimes.Singleton),
    factory: addSync(Lifetimes.Factory),
    factoryAsync: addAsync(Lifetimes.Factory),
    scoped: addSync(Lifetimes.Scoped),
    scopedAsync: addAsync(Lifetimes.Scoped),
  } as unknown as ComposedModuleBuilder<string, UsedModules, ModuleEntries>;
  return builder;
}

// ── createModule ────────────────────────────────────────────────────────────

type RuntimeModuleBuilder = ComposedModuleBuilder<ComposedModuleName, UsedModules, ModuleEntryMap>;
type RuntimeModuleSetup = (composedModuleBuilder: RuntimeModuleBuilder) => unknown;

export function createModule<const ModuleName extends ComposedModuleName, ModuleEntries extends ModuleEntryMap>(
  moduleName: PublicModuleName<ModuleName>,
  setup: (
    composedModuleBuilder: ComposedModuleBuilder<ModuleName, readonly [], {}>,
  ) => ComposedModuleBuilder<ModuleName, readonly [], ModuleEntries>,
): ComposedModule<ModuleName, ModuleEntries>;
export function createModule<
  const ModuleName extends ComposedModuleName,
  const Uses extends UsedModules,
  ModuleEntries extends ModuleEntryMap,
>(
  moduleName: PublicModuleName<ModuleName>,
  config: { uses: Uses },
  setup: (
    composedModuleBuilder: ComposedModuleBuilder<ModuleName, Uses, {}>,
  ) => ComposedModuleBuilder<ModuleName, Uses, ModuleEntries>,
): ComposedModule<ModuleName, ModuleEntries>;
export function createModule(
  moduleName: string,
  configOrSetup: { uses: readonly ComposedModule<ComposedModuleName, ModuleEntryMap>[] } | RuntimeModuleSetup,
  maybeSetup?: RuntimeModuleSetup,
): ComposedModule<string, ModuleEntryMap> {
  assertModuleName(moduleName);

  const usedModuleInternals = typeof configOrSetup === "function" ? [] : configOrSetup.uses.map(requireModuleInternals);
  const setup = (typeof configOrSetup === "function" ? configOrSetup : maybeSetup)!;

  assertNoNamespaceCollisions(moduleName, usedModuleInternals);

  const moduleEntryDefinitions = new ModuleEntryDefinitions(moduleName);
  const composedModuleBuilder = makeBuilder<typeof moduleName, ModuleEntryMap>(moduleName, moduleEntryDefinitions);
  try {
    setup(composedModuleBuilder);
  } finally {
    moduleEntryDefinitions.seal();
  }

  const entryDefinitions = Array.from(moduleEntryDefinitions.registeredDefinitions());
  const entryDefinitionsWithTokens = entryDefinitions.map(bundleModuleEntryDefinitionWithToken.bind(null, moduleName));

  const tokensByEntryName = new Map<ModuleEntryName, AnyToken<unknown>>(
    entryDefinitionsWithTokens.map(({ token, entryName }) => [entryName, token]),
  );

  const namespacePrototypes = buildNamespacePrototypes(tokensByEntryName);

  const buildProviderResolverNamespaces = createResolverNamespaceBuilder(
    moduleName,
    usedModuleInternals,
    namespacePrototypes,
  );

  const definitionsByEntryName = new Map<ModuleEntryName, Definition<unknown>>();
  const entryDefinitionsByEntryName = new Map<ModuleEntryName, ModuleEntryDefinitionWithToken>();
  for (const entryDefinitionWithToken of entryDefinitionsWithTokens) {
    entryDefinitionsByEntryName.set(entryDefinitionWithToken.entryName, entryDefinitionWithToken);
    definitionsByEntryName.set(
      entryDefinitionWithToken.entryName,
      toKernelDefinition(entryDefinitionWithToken, buildProviderResolverNamespaces),
    );
  }
  const kernelModule = createKernelModule((moduleBuilder) => {
    for (const definition of definitionsByEntryName.values()) moduleBuilder.define(definition);
  });

  const moduleInternals: ComposedModuleInternals = {
    name: moduleName,
    entryDefinitionsByEntryName: entryDefinitionsByEntryName,
    kernelModule: kernelModule,
    usedModules: usedModuleInternals,
    namespacePrototypes: namespacePrototypes,
    buildProviderResolverNamespaces: buildProviderResolverNamespaces,
  };

  const module = createComposedModule<string, ModuleEntryMap>(moduleName, (defineOverride) =>
    buildModuleOverride(moduleName, entryDefinitionsByEntryName, moduleInternals, defineOverride),
  );
  storeModuleInternals(module, moduleInternals);
  return module;
}

export function createContainer<const Parts extends readonly ContainerPart[]>(
  config: ContainerConfig<Parts>,
): ContainerView<Parts> {
  const { options = {}, parts } = config;
  const exposed: ComposedModuleInternals[] = [];
  const overrides: OverrideInternals[] = [];
  for (const part of parts) {
    const overrideInternals = findOverrideInternals(part as ModuleOverride<string>);
    if (overrideInternals) overrides.push(overrideInternals);
    else exposed.push(requireModuleInternals(part as ComposedModule<string, ModuleEntryMap>));
  }

  const wiring = wiringOf(exposed);

  for (const override of overrides) {
    if (!wiring.has(override.targetModule)) {
      throw new InvalidModuleUseError(
        `Override targets module '${override.targetModule.name}' which is not part of this container's wiring.`,
      );
    }
  }

  assertNoEntryReplacedTwice(overrides);

  const container = new Container(options);
  for (const wiringModule of wiring) {
    container.load(wiringModule.kernelModule);
  }
  for (const override of overrides) {
    container.load(buildOverrideKernelModule(override), { override: true });
  }

  return buildContainerView<Parts>(container, exposed);
}
