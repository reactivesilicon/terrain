# terrain — project status

> Maintainer notes. Updated 2026-12-22, branch `develop`.

## Where things stand

The latest published release is **terrain v1.4.0**

- npm package: **`terrain-di`**; the bare name `terrain` is squatted.
- GitHub Releases is the changelog channel; `CHANGELOG.md` was deliberately removed.
- `src/index.ts` exports the composition layer, the errors the public API can throw, and the option/disposer types. Tokens, the raw `Container`, the kernel `ModuleBuilder`, and the engine-only errors are internal implementation details reachable only by deep imports.
- `README.md` documents the composition API as the primary API.

## The 1.4.0 release

Kept as a minor version on purpose, like 1.3.0, although the registration syntax and the reserved entry names are breaking.

- **TypeScript 5.7 is the minimum for consumers**: on 5.0–5.6, some providers lose their contextual resolver type (`scoped({ repo: (r) => ({ log: r.Infra.logger() }) })` reports TS7006), a result of the object-key registration below. Checked on 2026-12-22 against the packed artifact with 5.7, 5.8, 5.9, 6.0, 7.0 and 7.1.
- **Less memory per scope**: the lifecycle lock and the dependency graphs are allocated once per container tree instead of being looked up through the root, which saves 14.4% per live scope in Node 24 benchmarks. Container and scope views also reuse their freshly built namespaces instead of copying them.
- **Entries registered as object keys; go-to-definition reaches the registration** (breaking): every builder and override method now takes `({ name: provider }, options?)` instead of `(name, provider, options?)`. A string literal type has no source location, so "go to definition" on an accessor (`app.Infra.logger`, `r.Infra.logger`, a scope view's) used to land on a mapped type; an object key is a declaration, and the accessor types now carry it through: they are mapped over the registration object itself (`ModuleEntriesOf`), and the sync/async accessor filtering goes through `Pick` (a mapped type over a filtered key union drops declarations). Pinned by `test/runs/editor-support.test.ts`, which asks the compiler's language server for each accessor's definition in `test/fixtures/go-to-definition.ts`. Every compile-time check stays (identifier and reserved names, in-module ordering, the sync/async split, per-lifetime options, typed `dispose`, override name/value/mode checks); one editor-facing cost below.
  - **One entry per call**: any check over all of the entry object's keys that TypeScript evaluates while inferring the object stops it from typing the provider's resolver, so the check sits in a rest parameter after the entry object (`OptionsForOneEntry`).
    - _Several entries_ require a `never` argument, so the call itself fails even if discarded. The check counts keys across unions and rejects string index signatures. A mapped constraint requires the key to be present.
    - _Zero entries_ and registrations typed as `{}` or `object` fail at compile time on both builders and overrides. The builder's `object` constraint distinguishes the first pass of resolver inference from an explicitly empty registration.
    - Options are checked once the provider type is known so resolver-dependent entries accept typed disposers. Single-signature mocks can be passed directly. Wrap overloaded providers in an arrow to select the resolver overload.
    - An invalid option preserves the resolver's type, but the failed registration can still leave later calls reporting `Property … does not exist`.
    - `onlyEntryOf` throws `InvalidModuleUseError` for non-object registrations, an incorrect entry count or a non-function provider. It captures the provider once and binds its receiver to the registration object.
  - **`__proto__` is reserved alongside `then`**. Both the plain and computed forms fail at compile time. At runtime a plain `{ __proto__: provider }` sets the prototype and leaves zero entries (`InvalidModuleUseError`). A computed `{ ["__proto__"]: provider }` creates a reserved key (`InvalidEntryNameError`). The null-prototype dictionaries from 1.3.0 still keep inherited names such as `toString` from looking like entries.
  - **Seven additional entry names are reserved** (breaking). TypeScript can infer the wrong resolver type from the inherited signatures of `toString`, `toLocaleString`, `valueOf`, `constructor`, `hasOwnProperty`, `isPrototypeOf` and `propertyIsEnumerable`. These names remain available for modules.
  - **Override completions and navigation**: `o.with({ | })` offers the module's sync entry names, `withAsync` its async ones, through an optional-keys intersection on the parameter that depends only on the module's entries. It maps over the entries themselves (`keyof Pick<…>`), so go-to-definition on an override's key lands on the registration of the entry it replaces. Both pinned by the same test.
  - **Override name errors are vaguer**: a wrong key reads `Type '() => Logger' is not assignable to type 'never'` (1.3.0: `'"loger"' is not assignable to '"logger" | "cfg"'`), and the runtime message is unchanged. Named marker types gave clear messages (`NotAnEntryOf<"Infra", "loger">`), but the implementation reads the provider through the same type, so the markers break its typing; the fix would be a cast or a runtime check added only for the types. With completions offering the names, typos are less likely.
- **Exported containers emit declarations**: `export const app = createContainer(…)` in a project with `declaration: true` failed with TS4023 ("using name 'ScopeMethod' … cannot be named"), in 1.3.0 too, because the view types refer to the `ScopeMethod` interface and the package did not export it. It is now a type export. Pinned by `test/runs/declaration-emit.test.ts`, which builds the package into a temporary directory and emits declarations for a consumer that exports a module, an override, a container and a scope.

## The 1.3.0 release

Kept as a minor version on purpose, although it contains breaking changes (the factory option rename, the per-lifetime option types, and the trimmed error exports below, and the server-runtime requirement); terrain has no users yet, so there is nothing to migrate. Runtime: Node.js ≥ 22 (`engines`; Node 20 is end-of-life). terrain imports the built-in `node:async_hooks`, so browser bundles, which were never a declared target but happened to work, now fail. Performance note, measured 2026-10-01: on Node 22, once terrain's first disposer runs `AsyncLocalStorage`, every `await` in the process costs ~75 ns more (~3× on a pure-await microbenchmark; far less in I/O-bound apps, and nothing extra if the app already uses `AsyncLocalStorage`, e.g. Next.js or OpenTelemetry). Node 24 has no such cost.

- **Direction: server-side DI.** Supported: Node.js ≥ 22, Bun, Deno, and frameworks' server code. Verified 2026-10-01 against the packed artifact: Node 20/22/24/26, Bun 1.4, Deno 2.9, and a Next.js 16 app (server component, server action, Node and Edge route handlers). TanStack Start's own server packages import the same `AsyncLocalStorage`. Cloudflare Workers need `nodejs_compat` (not tested here). Build uses `platform: "node"`; the published `.d.ts` does not reference Node types.
- **Concurrent disposal fix** (bug fix): disposal used to take the tree-wide lifecycle lock, so overlapping disposals rejected each other. Concurrent callback scopes (parallel requests) failed with `LifecycleOperationError` and skipped their teardown; `app.dispose()` while any scope was mid-disposal threw and left the app's own instances undisposed; and a second concurrent `dispose()` call resolved before teardown finished. Now:
  - each container records one disposal that every outside `dispose()` call joins and waits for;
  - an ancestor's cascade waits for a descendant's in-progress disposal (dependents before dependencies);
  - the lock (`src/container/lifecycle-lock.ts`) only makes load/unload exclusive against other lifecycle operations, so `LifecycleOperationError` is unreachable through the public API;
  - a disposal failure is reported once, to whoever started it (the explicit caller, or an ancestor's cascade); joining calls resolve. A repeat `dispose()` after a failure resolves, and a callback scope whose disposal the app's cascade started still returns its body result (both as in 1.2.0).
- **Disposers calling `dispose()`**: every user disposer runs inside an `AsyncLocalStorage` context holding its run (`Container.runDisposer`); each container tracks its unfinished runs (finished = returned, thrown, or its promise settled; a non-native thenable, outside the `Disposer` type, is still awaited by teardown but counts as finished at once). A `dispose()` from a still-running disposer returns at once if the target disposal would (transitively) wait on that disposer's container, starting the disposal if needed; otherwise it waits and is recorded as awaited by the run while pending. "Would wait on" follows subtree containment plus those recorded waits, so it covers the own container/ancestor case, sibling scopes whose disposers dispose each other (whether one starts or joins the other's disposal), longer cycles, and cycles across separate apps; a call with no cycle still waits. Code a finished disposer left behind waits like any outside caller. (1.2.0: resolved immediately when already disposing, else `LifecycleOperationError`.) Remaining limit, common to any library: a disposer waiting for something other than `dispose()` that only happens after teardown finishes waits on itself.
- **Failures no caller can receive** (unclaimed instances, and a disposal started by a disposer's own `dispose()`): go to `onDisposeError`; without a hook they are now printed with `console.error` (1.2.0: dropped silently). Not thrown: disposing an unclaimed instance also happens mid-request (a request scope ending while a resolution it started is in flight), so an unhandled rejection would crash a live server over one cleanup.
- **Async commit window closed** (bug fix): a resolved async singleton/scoped instance used to be cached a few microtasks after the teardown check, so a teardown landing in between missed it. Via `unload()`, depending on timing, the instance was either never disposed or disposed but left cached; either way a reload handed out the old instance instead of building a new one. Via `dispose()`, the caller received an instance whose disposer never ran — a variant already hidden by the disposal rework's one-microtask teardown delay, but only by timing. The instance is now committed inside `ResolutionCache.guard`, in the same synchronous step as the check. Pinned by a timing sweep.
- **`__proto__` entry names** (bug fix): an entry named `__proto__` had no accessor anywhere (view, scope view, provider resolvers): the entry-name dictionaries in `module-namespaces.ts` and `accessors.ts` were plain objects, where assigning `__proto__` sets the prototype instead of adding a key. They are now null-prototype, so every identifier really is a safe entry name.
- **`then` reserved as an entry name** (behavior change): `await` treats any object with a callable `then` as a promise, so a namespace holding an entry named `then` hung when awaited (e.g. returned from an async function). `then` is now rejected for entries at compile time and at runtime (`InvalidEntryNameError`); the reserved lists live in `validations/reserved-names.ts` (renamed from `reserved-module-names.ts`). Other names JavaScript calls implicitly (`toJSON`, `toString`, `valueOf`) only resolve the entry, so they stay allowed.
- **Duplicate overrides rejected** (behavior change): two overrides replacing the same entry used to resolve silently by list order (the last one won, so reordering `parts` swapped fakes). `createContainer` now throws `InvalidModuleUseError` naming the entry, matching the existing rule inside a single override; passing the same override twice counts too. Overrides of different entries of one module still combine, and same-named modules in a version diamond don't collide (the check compares entries' internal tokens, which are unique per module object).
- **Per-lifetime options; factory `dispose` renamed `disposeUnclaimed`** (breaking): a factory's `dispose` never ran at container teardown (its instances belong to the caller), only for an instance that finished building after its container started disposing, so the shared name promised the opposite. Factories now take `disposeUnclaimed`, at every layer (composition builder, overrides, internal engine `ModuleBuilder`). Each lifetime has its own public options type (`SingletonDefinitionOptions`, `ScopedDefinitionOptions`, `FactoryDefinitionOptions`; `DefinitionOptions` is gone), and the type-level entry model now records each entry's lifetime, so an override takes exactly the options of the entry it replaces at compile time (this also makes "`eager` needs a singleton original" a compile error, not runtime-only). An override still inherits only the lifetime; the original's own options don't carry over.
- **Error exports trimmed to what the public API can throw** (breaking): `src/index.ts` now lists its errors explicitly. No longer exported (engine-only, unreachable through `createModule`/`createContainer`): `LifecycleOperationError`, `ModuleOwnershipError`, `DependentInstanceError`, `DefinitionInUseError`, `ShadowedDefinitionError`, `DuplicateDefinitionError`, `InvalidDefinitionError`, `AsyncProviderError`, `SyncProviderError`, `MissingDependencyError`. Checked 2026-10-07 by logging every error constructed while the public-API suites (8 fuzzer seeds) and the example ran: none of these appeared. `ProviderExecutionError` and `CircularDependencyError` stay; probes confirmed both are reachable (a throwing provider; a cycle through an override). README's error list now carries one line per error.
- **Error messages speak the public vocabulary**: `ProviderExecutionError` says "Provider for entry 'M.x'" (was "token"), and `DuplicateEntryNameError` says "Duplicate entry name" (was "accessor"). Engine-only messages are unchanged.
- **Builders sealed after setup** (behavior change): a module builder used after `createModule` returned used to drop its late entries silently, and an override builder used after `override()` returned changed the already-created override for later containers. Both now throw `InvalidModuleUseError`, also when setup itself threw. Imperative registration during setup still works. `isFrameworkError` is now a type guard (`error is DIError`), so it narrows like `instanceof`.
- **Cleanup, no behavior change**: commented-out types removed and `SyncProvision`/`AsyncProvision` renamed `ErasedSyncProvider`/`ErasedAsyncProvider`; `assertNoNamespaceCollisions` moved from `wiring.ts` to `validations/name-validations.ts`. No TODOs left in `src`; lint is at 0 warnings.
- **Gate at this update**: `bun run quality` green, 259 tests across 18 files, coverage 100 / 99.34 / 100 / 100; the same suite passes on Node 22, Node 24, and Bun's runtime.

## Public API now

```ts
const Infra = createModule("Infra", (m) => m.single({ logger: (): Logger => new ConsoleLogger() }));
const Data = createModule("Data", { uses: [Infra] }, (m) =>
  m.single({ userRepo: (r): UserRepo => new InMemoryUserRepo(r.Infra.logger(), new Map([["1", "Ada"]])) }),
);
const UseCases = createModule("UseCases", { uses: [Data, Infra] }, (m) =>
  m.single({ findUser: (r): FindUserUseCase => new FindUserUseCase(r.Data.userRepo(), r.Infra.logger()) }),
);

const app = createContainer({ parts: [UseCases] });
app.UseCases.findUser().execute("1");
await app.dispose();
```

- **Config-object composition**: `createContainer({ options?, parts })`. `parts` are the modules/overrides to expose+wire; `options` carries engine `ContainerOptions` (currently `onDisposeError`, for disposal failures no caller can receive; printed with `console.error` when unset).
- **No public tokens**: entry names are the handles; internal tokens are minted as implementation currency.
- **Typed namespaces**: modules passed in `parts` are exposed as namespaces; transitive `uses` dependencies are wired but hidden unless passed explicitly.
- **Free identifier naming** allows any identifier outside the [reserved names](README.md#reserved-names). TypeScript checks these rules at compile time and the runtime validates dynamic input.
- **Chaining is the contract**: builder return types carry the entries registered so far. Imperative registration through a captured builder works during setup but is invisible to the module type; after `createModule` returns, the builder throws.
- **One call shape**: container views, scope views, and provider resolvers all resolve through module namespaces and entry accessors.
- **Sync/async split**: sync providers see only sync entries; async providers see sync and async entries. Async accessors return promises.
- **Lifetimes**: singleton, factory, scoped; sync and async forms for each.
- **Lifecycle**: `start`, callback/no-arg `scope`, reverse-order disposal, explicit disposers only.
- **Overrides**: `Module.override()` returns an inline override for `createContainer`; overrides rewire but never expose namespaces.
- **Closed views**: no public engine-container escape hatch.

## Composition semantics

- `uses` dependencies are loaded transitively.
- Exposure is explicit: only modules passed to `createContainer` get public namespaces.
- Shared dependency modules are deduplicated by module object identity; singleton entries from the same module object are shared by all importers.
- Version diamonds work: two importers can use different module objects with the same name, and each importer resolves its own dependency.
- Namespace collisions are rejected where they would be ambiguous: a module cannot directly use two same-named modules, and a container cannot expose two same-named modules.
- Cross-module cycles are unwritable because `uses` requires existing module values.
- In-module cycles are unwritable in typed code because a provider can only see earlier entries in the returned chain.

## Engine boundary

The v1 engine remains the runtime substrate:

- `src/container/` owns resolution, lifetimes, scopes, eager start, disposal, unload/override mechanics, lifecycle locking, async orphan handling, and dependency tracking.
- `src/module.ts`, `src/token.ts`, `src/types.ts`, and `src/accessors.ts` define the kernel concepts and shared accessor machinery.
- `src/module-composition/` owns names, module identity, `uses` wiring, typed resolver namespaces, view construction, and override UX.
- Shared vocabulary is engine-side and consumed upward: errors, lifetimes, token modes, resolver types, and accessor primitives.

The package entrypoint intentionally exports only the composition layer and the errors the public API can throw. The token engine is an internal implementation detail for the published package surface.

## Release notes for 1.2.0

Release positioning — everything in v1.1.0, plus:

- Container options via `createContainer({ options, parts })` (exposes `onDisposeError`; scopes inherit).
- Null-prototype accessor/namespace/view hardening (fixes entry-name collisions like `source`/`toString`).
- Relaxed module naming (any identifier except `scope`/`start`/`dispose`), with compile-time identifier guards for module and entry names.
- Concurrent async-cycle detection (hardening raw engine surface): a mutual async cycle resolved by concurrent `getAsync` calls used to deadlock, because coalescing joins an in-flight promise without extending the resolution chain the per-chain circular check inspects. A root-level dependency graph (`WaitForGraph`) now tracks in-flight provider dependencies — every `resolver.getAsync(T)` from inside a provider, whether built or coalesced — and throws `CircularDependencyError` on the request that would close a cycle, instead of hanging.
  - **Conservative by contract**: the engine treats `resolver.getAsync(T)` inside a provider as _dependency acquisition_, whether or not you await the returned promise. It does not (cannot) observe JavaScript await timing, so this is in-flight dependency tracking, not "live await" detection. Consequence: fire-and-forget `void resolver.getAsync(X)` or a `Promise.race` over resolutions inside a provider that forms a cycle is reported as circular even though it might not deadlock at runtime. This is intentional — a DI container reasons about the dependency graph. (Cycles are unwritable through the composition API regardless; this only affects raw-engine deep-import use.)

## Release checks

Run locally:

```sh
bun run quality
bun run build
npm pack --dry-run
npm view terrain-di version
```

Observed results for 1.4.0 (2026-12-22):

- `bun run quality`: passed.
- Tests: **328 passed, 1 skipped** across **20 files** (1 skipped file) with coverage gates met.
- Coverage summary: statements 100%, branches 99.36%, functions 100%, lines 100%.
- `bun run build`: passed; generates `dist/index.js` (imports only `node:async_hooks`) and `dist/index.d.ts` (no Node type references).
- `npm pack --dry-run`: exactly `LICENSE`, `README.md`, `dist/index.js`, `dist/index.d.ts`, `package.json`.

Before publishing:

- Let CI validate the exact release commit.
- Confirm the published version with `npm view terrain-di version`, and `npm pack --dry-run` (the tarball should contain only `LICENSE`, `README.md`, `dist/index.js`, `dist/index.d.ts`, `package.json`).
- Draft GitHub Release notes; no changelog file is expected.

## Examples

- `examples/public-api-usage.ts`: composition-first public API example with class-based logger/repository/use-case wiring, scopes, async config, and overrides.
- `examples/engine.ts`: deep-import reference for the internal token kernel. This is advanced/internal documentation, not the package entrypoint story.

Both examples are typechecked (`tsrs -p examples/tsconfig.json`, part of `typecheck:all`) and run in CI. There is no `examples/module-composition.ts` in the current tree.

## Deferred / open

These are not current release blockers unless the maintainer decides otherwise:

- **Public type vocabulary**: current exported names include `ComposedModule` and `ModuleOverride`. Earlier notes discussed renaming the layer type to `Module` and the kernel module to `DefinitionSet` at a v2 boundary; that rename is not done.
- **Module unload/hot-swap at the composition layer**: currently out of scope; `createContainer` is static composition.
- **Module-name aliasing**: only likely to matter if a third-party module ecosystem emerges.
- **Optional resolution**: no `getOrNull`-style API.
- **Generic inference through a used module, TypeScript 7.1**: matching a module against `ReturnType<typeof makeModule<infer T>>` gives `unknown` when `T` is reachable only through the resolver of a module in `uses`. TypeScript 6.0 and 7.0 infer `T`; 7.1.2 and the 7.2 nightly of 2026-12-17 do not, and tsrs matches them. A `@ts-expect-error` in `types.test.ts` marks it and will fail once inference works again. Upstream: [microsoft/TypeScript#64757](https://github.com/microsoft/TypeScript/issues/64757), with a proposed fix in #65077; both open on 2026-12-22.
- **Engine wait-for graph**: ~~the v1 coalesced async cycle deadlock remains an engine-level future item~~ — **resolved in 1.2.0** (see release notes): a root-level dependency graph turns the concurrent async cycle into a thrown `CircularDependencyError` instead of a hang. It is conservative by contract — `resolver.getAsync(T)` inside a provider counts as a dependency on T whether or not awaited — so it can reject fire-and-forget/`Promise.race` provider patterns. The composition layer's typed API makes those cycles unwritable in normal use; the graph hardens the raw engine surface.
- **Zero-cast accessor typing**: the composition builder still has one documented type-erasure seam (the module builder's phantom-builder cast in `composition.ts`; the override builder is typed by its interface, without a cast); full zero-cast typing is a possible future cleanup.
- **Broader disposal-error hook**: `onDisposeError` observes failures no caller can receive (unclaimed instances, disposals started by a disposer); a hook that also observes normal `dispose()` failures, which already reject to their caller, was considered and deferred.

## Engineering infrastructure

- Test runner: Vitest via `bun run test`; `bun test` is not the configured runner.
- Full gate: `bun run quality` = oxlint + oxfmt + typechecks (`typecheck:all` = source + test + examples) + coverage-gated Vitest.
- Compiler: [`tsrs`](https://github.com/oxc-project/tsrs) 7.1, the Oxc port of TypeScript 7.1; the `typescript` package is not installed. Its minor version follows TypeScript's, so the range is `~7.1.0`.
- Lint: oxlint with type-aware rules, run by the `tsrs-lint` binary that ships with `tsrs`. Warnings fail the gate.
- Build: `bun run build` via `tsdown`. Declarations come from its `tsrs` generator, which tsdown still labels experimental.
- Editor tests (`editor-support`, `declaration-emit`) drive `tsrs --lsp` through `test/language-server.ts`, because the compiler's JavaScript API has no go-to-definition or rename.
- Run `bun run bench:types` to benchmark generated consumers against a temporary build of the bundled declarations.
  Each sample runs `tsrs --extendedDiagnostics` in a fresh Node process. The table subtracts the import-only median
  from each measurement. Memory is the compiler's reported heap usage. Compare ranges on the same machine and
  toolchain; results from before the move to tsrs are not comparable. Use `MEASURE_ROUNDS=5 bun run bench:types` for more samples than the default three.
- Fuzzers print `TEST_SEED` for replay:
  - `test/runs/stress.test.ts`
  - `test/runs/stress-module-composition.test.ts`
- Coverage gates in `quality`: statements 99, branches 97, functions 99, lines 100.
- CI (`.github/workflows/ci.yml`): the quality gate runs on Node 22 and 24 (the supported range), plus the Vitest suite on Bun's runtime (`bunx --bun vitest run`), then the build and both examples.

## Conventions to uphold

See `.agents/skills/code-clarity/SKILL.md`.

- Names do the narration; comments do the proofs.
- Prefer compile-time enforcement with runtime backstops for untyped callers.
- Fail loudly in the safe direction.
- Keep engine responsibilities and composition-layer responsibilities separate.
- Discuss design/naming before code when the change affects public API shape.
- Release-quality changes should land with tests and a green gate.

## Verification quickstart

```sh
bun run quality
bun run build
bun examples/public-api-usage.ts
TEST_SEED=<n> bun run test
```
