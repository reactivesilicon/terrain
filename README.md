# terrain

[![CI](https://github.com/reactivesilicon/terrain/actions/workflows/ci.yml/badge.svg)](https://github.com/reactivesilicon/terrain/actions/workflows/ci.yml)

A pragmatic TypeScript dependency injection container.

No decorators. No reflection. No runtime dependencies. You define modules by name, declare what each one uses, and compose them into a container. Dependencies are resolved through typed namespaces, with no tokens, no casts, and no service locator plumbing. Wrong wiring fails loudly, and as much of it as possible fails at compile time.

> **Evaluating terrain?** [docs/TECHNICAL.md](https://github.com/reactivesilicon/terrain/blob/main/docs/TECHNICAL.md) covers the design rationale, guarantees, known limits, and comparisons with other DI libraries.

## Installation

```sh
bun add terrain-di
```

Or with npm:

```sh
npm install terrain-di
```

Requires TypeScript 5.7 or newer. With older versions, some providers lose the type of their resolver.

## Contents

- [Why terrain?](#why-terrain)
- [Quick start](#quick-start)
- [Modules](#modules)
- [Composition with `uses`](#composition-with-uses)
- [Resolvers and namespaces](#resolvers-and-namespaces)
- [Lifetimes](#lifetimes)
- [Async entries](#async-entries) · [Eager initialization](#eager-initialization)
- [Scopes](#scopes) · [Disposal](#disposal)
- [Testing with overrides](#testing-with-overrides)
- [Guardrails](#guardrails) · [Known limitations](#known-limitations)
- [Error types](#error-types) · [API](#api)

## Why terrain?

`terrain` is designed for TypeScript projects that want dependency injection without runtime magic.

**No tokens, no casts:**

- modules are named; entries are named; resolution reads like an API
- types flow from the providers themselves — annotate a provider's return type and that type appears everywhere the entry is used, with no generic service-location calls and no token plumbing
- the sync/async split is compile-time: a sync provider can only reach sync entries; async entries resolve as promises

**Composition that the types enforce:**

- a module declares the modules it `uses`; their entries become available under their names inside its providers
- wiring is transitive (a used module is loaded automatically) but **exposure is explicit** — only the modules you hand to `createContainer` get a public namespace, so layers stay isolated by construction
- a module can only `uses` modules that already exist, so cross-module cycles are unwritable; a provider can only reach entries defined before it, so in-module cycles are unwritable

**Lifecycle, handled:**

- singleton, factory, and scoped lifetimes; sync and async providers
- request scopes (`app.scope(...)`) that are always disposed
- explicit, per-entry disposal in reverse creation order
- eager boot (`{ eager: true }` + `app.start()`) so connections fail at startup, not on the first request

**Wrong wiring fails loudly:**

- captive-dependency detection (a singleton may not depend on a scoped entry)
- duplicate entry names, duplicate module names, and non-identifier names are rejected
- only modules made by `createModule` are accepted — structural look-alikes throw

## Quick start

```ts
import { createContainer, createModule } from "terrain-di";

interface Logger {
  info(message: string): void;
}

interface UserRepo {
  find(id: string): string | null;
}

class ConsoleLogger implements Logger {
  info(message: string): void {
    console.log(message);
  }
}

class InMemoryUserRepo implements UserRepo {
  constructor(
    private readonly logger: Logger,
    private readonly rows: ReadonlyMap<string, string>,
  ) {}

  find(id: string): string | null {
    this.logger.info(`Finding user: ${id}`);
    return this.rows.get(id) ?? null;
  }
}

class FindUserUseCase {
  constructor(
    private readonly users: UserRepo,
    private readonly logger: Logger,
  ) {}

  execute(id: string): string {
    this.logger.info(`Running find-user use case: ${id}`);
    const user = this.users.find(id);
    return user ? `Found ${user}` : "User not found";
  }
}

// A module is named, and so is each of its entries. The provider's return type
// is the entry's type — no token or annotation needed at the call site.
const Infra = createModule("Infra", (m) => m.single({ logger: (): Logger => new ConsoleLogger() }));

// Data declares that it uses Infra. Inside its providers, Infra's entries are
// available under `r.Infra`.
const Data = createModule("Data", { uses: [Infra] }, (m) =>
  m.single({ userRepo: (r): UserRepo => new InMemoryUserRepo(r.Infra.logger(), new Map([["1", "Ada"]])) }),
);

const UseCases = createModule("UseCases", { uses: [Data, Infra] }, (m) =>
  m.single({ findUser: (r): FindUserUseCase => new FindUserUseCase(r.Data.userRepo(), r.Infra.logger()) }),
);

// Compose. Passing UseCases wires Data and Infra transitively, but only
// UseCases is exposed as a public namespace.
const app = createContainer({ parts: [UseCases] });
const findUser = app.UseCases.findUser(); // FindUserUseCase

findUser.execute("1"); // typed, token-free

await app.dispose();
```

Module names are the namespaces; entry names are the accessors. Everything in between — tokens, registration, resolution — is handled internally.

## Modules

A module groups named entries. It can only be created through `createModule` — the type system and runtime both reject hand-built look-alikes (`ForeignModuleError`).

```ts
const Infra = createModule("Infra", (m) =>
  m
    .single({ config: () => ({ databaseUrl: "postgres://localhost/app" }) })
    .single({ logger: (): Logger => new ConsoleLogger() }),
);
```

**Each builder call registers one entry, written as an object key.** Go-to-definition on `app.Infra.logger` or `r.Infra.logger` lands on the key that registered it. Use one own enumerable string key per call. Keep that key required and visible in the type when passing a variable to a builder or override.

Wrap overloaded providers in an arrow such as `m.single({ logger: (r) => makeLogger(r) })` so TypeScript selects the correct overload.

Builders and overrides capture the provider at registration time. In a provider method, `this` refers to the registration object.

**The chain is the contract.** Each builder call returns a new builder whose type carries the entries registered so far. Keep `setup` a single returned chain — that is how types accumulate. Capturing the builder and registering imperatively is a runtime escape hatch; TypeScript cannot see the entries added that way, so the public module type will not reflect them. A builder used after `createModule` has returned throws `InvalidModuleUseError` (and so does an override builder used after `override()` has returned):

```ts
// Do this — one returned chain. `b` can resolve `a`, and both are typed.
createModule("Infra", (m) => m.single({ a: () => 1 }).single({ b: (r) => r.Infra.a() + 1 }));

// Not this — it registers at runtime, but the module type has no `a` or `b`.
createModule("Infra", (m) => {
  m.single({ a: () => 1 });
  m.single({ b: () => 2 });
  return m;
});
```

**Module and entry names may be any identifier, with a few reserved exceptions** (below). The type signature rejects reserved and non-identifier names at compile time; runtime backstops re-validate dynamic names (`InvalidModuleNameError`, `InvalidEntryNameError`).

### Reserved names

- **Module names `scope`, `start`, `dispose`**: module names become namespaces on the container view, and these are the view's own methods.
- **Entry name `then`**: `await` treats any object with a callable `then` as a promise, so a namespace holding such an entry would hang when awaited.
- **Entry name `__proto__`**: entries are written as object keys, and a `{ __proto__: … }` key sets the object's prototype instead of adding a key.
- **Entry names inherited from `Object`** include `toString`, `toLocaleString`, `valueOf`, `constructor`, `hasOwnProperty`, `isPrototypeOf` and `propertyIsEnumerable`. These seven names are reserved because their inherited signatures interfere with TypeScript's inference of the provider's resolver. They remain valid module names.

## Composition with `uses`

A module lists the modules it depends on in `{ uses: [...] }`. Their entries then appear, under their module names, in this module's provider resolvers.

```ts
const Domain = createModule("Domain", { uses: [Data] }, (m) =>
  m.single({
    userService: (r) => ({
      getUser: (id: string) => r.Data.userRepo().find(id),
    }),
  }),
);
```

**Wiring is transitive; exposure is explicit.** When you compose a container, every `uses` dependency is loaded automatically — `Domain` pulls in `Data`, which pulls in `Infra`. But only the modules you pass to `createContainer` get a public namespace:

```ts
const app = createContainer({ parts: [Domain] }); // Data and Infra are wired, but hidden

app.Domain.userService().getUser("1"); // ok
app.Data; // type error — Data is wired but not exposed
```

This makes layer boundaries a compile-time fact: callers cannot reach past the namespaces the composition root exposes. Pass the lower modules too if you want their namespaces:

```ts
const app = createContainer({ parts: [Infra, Data, Domain] }); // all three exposed
```

**`uses` only accepts modules that already exist**, so a module can never (transitively) depend on itself — cross-module cycles are unwritable.

If two modules use the same module object, that dependency is wired once; singleton entries from it are shared by every importer. Different module objects with the same name are distinct dependencies, which is what lets version diamonds work.

A version diamond is fine: `A` can use `Core` v1 while `B` uses `Core` v2, and each importer's `r.Core` resolves to the exact module it imported. A conflict only appears where one namespace would need to hold both: a module cannot directly `uses` two modules with the same name, and a container cannot expose two modules with the same name (`DuplicateModuleNameError`).

## Resolvers and namespaces

The resolver a provider receives is namespaces all the way down — one uniform call shape, identical to the container view:

- **imported modules** appear under their names: `r.Infra.logger()`
- **the module's own earlier entries** appear under its own name: `r.Data.rows()`

```ts
const Data = createModule("Data", { uses: [Infra] }, (m) =>
  m
    .single({ rows: () => new Map([["1", "Ada"]]) })
    .single({ userRepo: (r): UserRepo => new InMemoryUserRepo(r.Infra.logger(), r.Data.rows()) }),
);
```

`userRepo` can read `r.Data.rows()` because `rows` was defined before it. Referencing an entry defined _later_ in the chain is a type error — this is what makes in-module cycles impossible to write.

**Sync providers see only sync entries.** A `single` / `factory` / `scoped` provider's resolver exposes only the synchronous entries of its imports. Async entries are reachable only from async providers, so async construction can never hide behind a synchronous call:

```ts
const Infra = createModule("Infra", (m) =>
  m.single({ logger: (): Logger => new ConsoleLogger() }).singleAsync({ config: async () => loadConfig() }),
);

createModule("Data", { uses: [Infra] }, (m) =>
  m.single({
    userRepo: (r): UserRepo => {
      r.Infra.logger(); // ok — sync entry
      // r.Infra.config(); // type error — async entry, unreachable from a sync provider
      return new InMemoryUserRepo(r.Infra.logger(), new Map<string, string>());
    },
  }),
);
```

## Lifetimes

Each entry has a lifetime, chosen by the builder method.

### Singleton — `single` / `singleAsync`

One instance for the whole container, created on first use and cached.

```ts
m.single({ logger: (): Logger => new ConsoleLogger() });
```

```ts
app.Infra.logger() === app.Infra.logger(); // true
```

### Factory — `factory` / `factoryAsync`

A new instance on every resolution.

```ts
m.factory({ requestId: () => crypto.randomUUID() });
```

```ts
app.Infra.requestId() === app.Infra.requestId(); // false
```

### Scoped — `scoped` / `scopedAsync`

One instance per scope (see [Scopes](#scopes)).

```ts
m.scoped({ requestContext: () => new RequestContext() });
```

A scoped entry resolved on the root container caches there until the root is disposed; resolved inside a scope, each scope holds its own instance.

## Async entries

Async entries use the `*Async` builder methods and resolve to a `Promise`. The accessor's return type reflects this automatically — sync entries are `() => T`, async entries are `() => Promise<T>`.

```ts
const Infra = createModule("Infra", (m) =>
  m.singleAsync({
    database: async () => {
      const db = new Database();
      await db.connect();
      return db;
    },
  }),
);

const app = createContainer({ parts: [Infra] });

const db = await app.Infra.database(); // () => Promise<Database>
```

The async builder methods are `singleAsync`, `factoryAsync`, and `scopedAsync`. An async provider's resolver can reach both sync and async entries of its imports.

## Eager initialization

Resolution is lazy: an entry is constructed the first time it is resolved. For work that must finish at boot — database connections, cache warmups — mark a singleton `eager` and call `start()` before serving traffic:

```ts
const Infra = createModule("Infra", (m) =>
  m.singleAsync(
    { database: async () => connect() },
    {
      eager: true,
      dispose: (db) => db.close(),
    },
  ),
);

const app = createContainer({ parts: [Infra] });
await app.start(); // constructs every eager singleton, in parallel
server.listen(3000); // first request hits warm caches
```

`start()` resolves every eager entry in the container, in parallel, and rejects with an `AggregateError` if any construction fails — failures surface at boot, not on the first request. It is idempotent.

Only `single` and `singleAsync` accept `eager` — factories cache nothing, and a scoped entry has no scope to construct into at boot. Both misuses are compile-time errors.

## Scopes

A scope is a child of the container that gives scoped entries their own instances and can be disposed independently — ideal for per-request work.

The callback form creates a scope, runs your work, and **always disposes it** afterwards (returning your work's result):

```ts
const user = await app.scope(async (req) => {
  return req.Domain.userService().getUser("1");
});
```

If the body throws and disposal also throws, `scope` throws an `AggregateError` containing both. Scopes nest — a request scope can open transaction sub-scopes with `req.scope(...)`.

The no-argument form returns a scope view you dispose yourself:

```ts
const req = app.scope();
try {
  req.Domain.userService().getUser("1");
} finally {
  await req.dispose();
}
```

## Disposal

Teardown is registered per singleton or scoped entry with the `{ dispose }` option. The container disposes exactly what you registered — an instance that merely happens to have a `dispose()` method is never touched.

```ts
m.single(
  { pool: () => new Pool(config) },
  {
    dispose: (pool) => pool.end(),
  },
);
```

This works with any teardown method name (`close`, `destroy`, `end`, …), and the disposer is typed to the entry's value. A disposer may be async even for a sync entry — disposal always runs in an async context:

```ts
type Disposer<T> = (instance: T) => void | Promise<void>;
```

```ts
await app.dispose();
```

**Factories are different.** A factory hands out a new instance on every call, and those instances belong to the caller: the container doesn't keep them, so it never disposes an instance it handed out. Close those yourself. What a factory can register is `disposeUnclaimed`, for an instance nobody claimed: one that finishes building after its container started disposing, so it was never handed out. terrain cleans that one up:

```ts
m.factoryAsync(
  { db: async () => openDb() },
  {
    disposeUnclaimed: (db) => closeDb(db), // only for a connection nobody received
  },
);

const db = await app.Infra.db();
try {
  await db.query("select 1");
} finally {
  await closeDb(db); // a connection you received is yours to close
}
```

Disposal runs in **reverse creation order**, so dependents are torn down before their dependencies. Disposing the container cascades to all of its scopes, waiting for any scope that is already mid-disposal. `dispose()` is idempotent: repeated and concurrent calls all settle once teardown has finished. If disposers fail, the call that started the disposal rejects with an `AggregateError` (for a scope reached by the container's cascade, that is the container's `dispose()`); every other call just waits for teardown.

A disposer may call `dispose()` on its own container or scope, or on an ancestor: the call returns at once and teardown carries on, since the disposer is part of the teardown it would otherwise wait for. If that container wasn't disposing yet (a scope's disposer shutting down the app), the call starts its disposal; nobody can await that outcome, so its failures go to `onDisposeError`. This covers anything the disposer does while it is still running, including after an `await` or in an event listener it fires. Once the disposer has finished, code it left behind (a timer, say) is an outside caller and waits for teardown like one:

```ts
m.single(
  { server: () => startServer() },
  {
    dispose: async (server): Promise<void> => {
      await server.close();
      await app.dispose(); // returns at once; the app's teardown continues
    },
  },
);
```

The same holds between disposers: a disposer's `dispose()` call never waits on a disposal that is itself waiting on that disposer, so disposers that dispose each other's scopes, or each other's apps, can't deadlock. The one thing a disposer can't do is wait for something other than `dispose()` that only happens _after_ teardown finishes; that waits on itself.

## Testing with overrides

Derive an override from a module to replace some of its entries, then pass the override into `createContainer` alongside the modules. The override rewires; it never adds a namespace of its own.

```ts
class SilentLogger implements Logger {
  info(_message: string): void {}
}

const FakeInfra = Infra.override((o) => o.with({ logger: (): Logger => new SilentLogger() }));

const app = createContainer({ parts: [UseCases, FakeInfra] }); // real wiring + the fake
app.UseCases.findUser().execute("1"); // runs against the fake logger
```

Overrides are fully checked against the original: entry names, value types, and the sync/async mode must match (`with` for sync entries, `withAsync` for async). Only the lifetime carries over from the original, and it decides which options the override takes: `dispose` and `eager` for a singleton, `dispose` for a scoped entry, `disposeUnclaimed` for a factory. The original's own options don't apply to the fake: pass them to `with`/`withAsync` if the fake needs them. Once overridden, the original is never built, and `start()` won't build the fake unless its override passes `eager: true` too.

An override applies to **every** importer of the target module — overriding `Infra` affects `Data`, `Domain`, `UseCases`, or any other consumer in the graph. That's the point: you fake one thing and the whole graph picks it up. Overriding works on transitive, unexposed modules as well. An override whose target isn't part of the container's wiring is rejected (`InvalidModuleUseError`).

Several overrides can be combined, including several of the same module, as long as each entry is replaced at most once per container. Two overrides replacing the same entry have no right answer, so `createContainer` rejects them (`InvalidModuleUseError`) rather than letting list order pick one:

```ts
const Services = createModule("Services", (m) =>
  m.single({ logger: (): Logger => new ConsoleLogger() }).single({ now: () => () => Date.now() }),
);

const silentLogger = Services.override((o) => o.with({ logger: (): Logger => new SilentLogger() }));
const frozenTime = Services.override((o) => o.with({ now: () => () => 0 }));
const loudLogger = Services.override((o) => o.with({ logger: (): Logger => new ConsoleLogger() }));

createContainer({ parts: [Services, silentLogger, frozenTime] }); // ok: different entries
createContainer({ parts: [Services, silentLogger, loudLogger] }); // throws: 'Services.logger' replaced twice
```

An override provider may resolve the module's _other_ entries (`r.Infra.someOther()`), but fakes are expected to be self-contained — the original's imports are reachable at runtime but not surfaced in the override's types.

## Guardrails

The type system catches the wiring mistakes it can express:

- **In-module cycles are unwritable** — a provider can only reference entries defined before it.
- **Cross-module cycles are unwritable** — `uses` only accepts modules that already exist.
- **Sync providers can't reach async entries** of their imports.
- **Unknown module or entry names** are type errors.
- **[Reserved names](#reserved-names)** and **non-identifier module or entry names** are rejected before runtime.

Runtime backstops catch invalid dynamic input and lifecycle failures, each as a `DIError` subclass:

- **Module names must be identifiers and not reserved view names** (`InvalidModuleNameError`).
- **Entry names must be identifiers** outside the [reserved list](#reserved-names) (`InvalidEntryNameError`). A plain `{ __proto__: provider }` sets the object's prototype and leaves no entry, so it triggers `InvalidModuleUseError`.
- **Duplicate entry and module names** are rejected (`DuplicateEntryNameError`, `DuplicateModuleNameError`).
- **Runtime dependency cycles through escape hatches** throw `CircularDependencyError`; concurrent async cycles are detected instead of hanging.
- **Only modules created by `createModule` are accepted** (`ForeignModuleError`).

### Circular dependencies

Through the composition API, cycles are structurally unwritable: an entry can only reference entries defined before it, and a module can only `uses` modules that already exist. The lower engine still backstops raw-engine/deep-import use. Direct cycles throw `CircularDependencyError`, and concurrent async cycles are tracked across in-flight resolutions so they throw instead of deadlocking.

That async check is intentionally conservative: `resolver.getAsync(T)` inside a provider counts as dependency acquisition whether the returned promise is awaited, returned, raced, or ignored. terrain reasons about the dependency graph, not JavaScript await timing.

### Captive dependencies

A singleton cannot depend on a scoped entry — it would outlive the scope it captured.

```ts
const Infra = createModule("Infra", (m) =>
  m.scoped({ request: () => new RequestContext() }).single({
    service: (r) => {
      const request = r.Infra.request();
      return new Service(request);
    },
  }),
);
```

Throws `CaptiveDependencyError` on resolution.

### Provider failures

A provider that throws during construction is wrapped in `ProviderExecutionError` (unless it already is a framework error); the original error is its `cause`.

## Known limitations

- **Server-side only.** terrain needs a server runtime (Node.js ≥ 22, Bun, Deno); importing it into a browser bundle fails at build time on `node:async_hooks`.
- **Composition is static.** `createContainer` builds a fixed graph; there is no runtime unload or hot-swap of a composed container. Build a fresh container instead (this is also the testing model — a new container per test).
- **The chain is the contract.** Imperative registration on a captured builder runs at runtime but is invisible to the types — keep `setup` a single returned chain.

## Error types

`terrain` exports every error its API can throw:

```ts
import {
  CaptiveDependencyError, // a singleton depends on a scoped entry
  CircularDependencyError, // a dependency cycle (possible through overrides or untyped code)
  DisposedContainerError, // the container or scope was disposed
  DuplicateEntryNameError, // two entries with one name in a module
  DuplicateModuleNameError, // two exposed modules with one name
  ForeignModuleError, // a value not made by createModule
  InvalidEntryNameError, // an entry name that isn't an identifier
  InvalidModuleNameError, // a module name that isn't an identifier, or is reserved
  InvalidModuleUseError, // misuse of uses or overrides
  ProviderExecutionError, // a provider threw; the original error is its cause
} from "terrain-di";
```

All framework errors extend `DIError`:

```ts
import { DIError, isFrameworkError } from "terrain-di";

try {
  app.UseCases.findUser().execute("1");
} catch (error) {
  if (error instanceof DIError) {
    // terrain-raised error
  }
}
```

`isFrameworkError(error)` is a predicate equivalent to `error instanceof DIError`, useful when you'd rather not import the base class.

## API

### `createModule`

```ts
function createModule(name, setup): ComposedModule;
function createModule(name, { uses }, setup): ComposedModule;
```

Module and entry names must be identifiers and follow the [reserved name rules](#reserved-names). `setup` receives a builder and must **return the chain**. With `{ uses }`, the used modules' entries are available in every provider resolver under their module names.

Builder methods — each takes `({ name: provider }, options?)`, one entry per call, and returns the next builder in the chain:

```ts
m.single({ name: provider }, options?);       // options: { dispose?, eager? }
m.singleAsync({ name: provider }, options?);  // options: { dispose?, eager? }

m.factory({ name: provider }, options?);      // options: { disposeUnclaimed? }
m.factoryAsync({ name: provider }, options?); // options: { disposeUnclaimed? }

m.scoped({ name: provider }, options?);       // options: { dispose? }
m.scopedAsync({ name: provider }, options?);  // options: { dispose? }
```

`dispose: (instance: T) => void | Promise<void>` registers teardown for a singleton or scoped entry. `disposeUnclaimed` (factories only) cleans up an instance that finished building after its container started disposing, so nobody received it (see [Disposal](#disposal)). `eager: true` (singletons only) marks the entry for `start()`. An option that doesn't fit the entry's lifetime is a compile error.

Sync methods (`single`, `factory`, `scoped`) receive a resolver with only sync entries. Async methods (`singleAsync`, `factoryAsync`, `scopedAsync`) receive a resolver with both sync and async entries. Accessors mirror the mode: sync entries are `() => T`; async entries are `() => Promise<T>`.

### `createContainer`

```ts
function createContainer<Parts>(config: { options?: ContainerOptions; parts: Parts }): ContainerView<Parts>;
```

`config.parts` are modules and module overrides, mixed in one list. Modules passed here are exposed as namespaces; their `uses` dependencies are wired transitively but not exposed. Overrides rewire their target module without exposing a namespace.

`config.options` configures the root engine container, and scopes inherit those options:

```ts
const app = createContainer({
  options: {
    onDisposeError: (error) => report(error),
  },
  parts: [UseCases],
});
```

`options.onDisposeError` observes disposal failures that no caller can receive: an unclaimed instance (one that finishes building after the view started disposing, so nobody received it, and terrain disposes it immediately), and a disposal started by a disposer's own `dispose()` call. Without a hook, these failures are printed with `console.error` rather than lost (and rather than thrown, so one failed cleanup can't crash the process). Normal `dispose()` failures are not reported there; `dispose()` still rejects with an `AggregateError`.

The returned view exposes one namespace per exposed module, plus:

```ts
app.start(); // Promise<void> — construct eager singletons, in parallel
app.scope(); // ScopeView — dispose it yourself
app.scope(async (view) => result); // Promise<result> — scope auto-disposed
app.dispose(); // Promise<void> — reverse-order teardown, cascades to scopes; idempotent
```

A `ScopeView` is the same shape minus `start()` — namespaces, `scope` (scopes nest), and `dispose`.

### `Module.override`

```ts
const fake = SomeModule.override((o) =>
  o
    .with({ name: provider }, options?) //      options: those of the replaced entry's lifetime
    .withAsync({ name: provider }, options?), // options: those of the replaced entry's lifetime
);
```

Replaces entries of the module it was derived from. `with` targets sync entries, `withAsync` async ones; entry names, value types, and modes are checked against the original. Only the lifetime is inherited, and it decides the override's options (as for the builder methods above); the original's own options don't carry over. Pass the result into `createContainer`.

An override must replace at least one entry, and duplicate replacements are rejected, both within one override and across the overrides passed to one `createContainer`.

## License

MIT
