import { describe, expectTypeOf, it, vi } from "vitest";

import {
  createContainer,
  createModule,
  DIError,
  isFrameworkError,
  type ComposedModule,
  type ComposedModuleBuilder,
  type ContainerConfig,
  type ContainerOptions,
  type OverrideBuilder,
} from "../../src";

// Positive type-contract assertions. These are no-ops at runtime; their
// enforcement path is `bun run typecheck:test` (tsrs -p tsconfig.test.json),
// NOT `vitest run`. A wrong assertion surfaces only as a type error. Every
// accessor-return assertion is paired with `.not.toBeAny()` because the whole
// point is to catch an `any`-leak through the composition builder's casts —
// an `any` silently satisfies every existing `@ts-expect-error` test.

interface Logger {
  info(message: string): void;
}
interface UserRepo {
  find(id: string): string | null;
}

describe("module builder inference", () => {
  it("recovers the generic config type even when the public entry returns a string", () => {
    function withConfig<T>(config: T) {
      const Config = createModule("Config", (m) => m.single({ config: () => config }));
      return createModule("App", { uses: [Config] }, (m) => m.single({ read: (r) => String(r.Config.config()) }));
    }
    type ConfigOf<Module> = Module extends ReturnType<typeof withConfig<infer T>> ? T : never;

    const App = withConfig(123);
    // @ts-expect-error known limitation: TypeScript 7.1 infers unknown (6.0 and 7.0 inferred number)
    // when T is reachable only through the resolver of a used module.
    expectTypeOf<ConfigOf<typeof App>>().toEqualTypeOf<number>();
  });

  it("uses the expected module and builder types to infer literals and nested parameters", () => {
    const original = createModule("App", (m) => m.single({ id: () => 1 as const }));
    const copy: typeof original = createModule("App", (m) => m.single({ id: () => 1 }));
    const app = createContainer({ parts: [copy] });
    expectTypeOf(app.App.id()).toEqualTypeOf<1>();
    expectTypeOf(app.App.id()).not.toBeAny();

    void function compileOnly(builder: ComposedModuleBuilder<"App", readonly [], {}>) {
      const increment = builder.single({ increment: () => (value: number) => value + 1 });
      const replacement: typeof increment = builder.single({
        increment: () => (value) => {
          expectTypeOf(value).toEqualTypeOf<number>();
          return value + 1;
        },
      });
      return replacement;
    };
  });

  it("recovers the original entry value from generic registration and override helpers", () => {
    type Entries<T> = { id: { mode: "sync"; lifetime: "singleton"; value: T } };
    type Database<T> = ComposedModule<"Database", Entries<T>>;
    function register<T>(builder: ComposedModuleBuilder<"App", readonly [Database<T>], {}>) {
      return builder.single({ seed: () => 1 });
    }
    function replace<T>(builder: OverrideBuilder<"Database", Entries<T>>, value: T) {
      return builder.with({ id: () => value });
    }
    type ImportedValue<Builder> = Builder extends ReturnType<typeof register<infer T>> ? T : never;
    type ReplacedValue<Builder> = Builder extends ReturnType<typeof replace<infer T>> ? T : never;

    expectTypeOf<ImportedValue<ReturnType<typeof register<number>>>>().toEqualTypeOf<number>();
    expectTypeOf<ReplacedValue<ReturnType<typeof replace<number>>>>().toEqualTypeOf<number>();
  });

  it("keeps imported accessors available after forwarding a generic registration", () => {
    const Infra = createModule("Infra", (m) => m.single({ db: () => 1 }));
    type Builder = ComposedModuleBuilder<"App", readonly [typeof Infra], {}>;
    function addDatabaseRead<Entry extends { [Key in keyof Entry]-?: any }>(
      builder: Builder,
      ...args: Parameters<typeof builder.single<Entry>>
    ) {
      return builder.single<Entry>(...args).single({ read: (r) => r.Infra.db() });
    }

    const App = createModule("App", { uses: [Infra] }, (m) =>
      addDatabaseRead<{ seed: () => number }>(m, { seed: () => 1 }),
    );
    const app = createContainer({ parts: [App] });
    expectTypeOf(app.App.read()).toEqualTypeOf<number>();
    expectTypeOf(app.App.read()).not.toBeAny();
  });

  it("preserves the exact imports tuple through generic registration", () => {
    const Infra = createModule("Infra", (m) => m.single({ db: () => 1 }));
    type Modules = readonly ComposedModule<string, {}>[];
    function register<Uses extends Modules>(builder: ComposedModuleBuilder<"App", Uses, {}>) {
      return builder.single({ seed: () => 1 });
    }
    type ImportsOf<Builder> = Builder extends ComposedModuleBuilder<"App", infer Uses, infer _Entries> ? Uses : never;
    type AfterRegistration<Uses extends Modules> = ImportsOf<ReturnType<typeof register<Uses>>>;

    type BrandedImports = readonly [typeof Infra] & { brand: "infra" };
    type VariadicImports = [typeof Infra, ...(typeof Infra)[]];
    expectTypeOf<AfterRegistration<BrandedImports>>().toEqualTypeOf<BrandedImports>();
    expectTypeOf<AfterRegistration<VariadicImports>>().toEqualTypeOf<VariadicImports>();
  });
});

describe("public type contract (positive assertions)", () => {
  it("container accessors have exact sync/async return types — no any-leak", () => {
    const Infra = createModule("Infra", (m) =>
      m
        .single({ logger: (): Logger => ({ info() {} }) })
        .singleAsync({ config: async () => ({ env: "prod" as const }) }),
    );
    const app = createContainer({ parts: [Infra] });

    expectTypeOf(app.Infra.logger).toEqualTypeOf<() => Logger>();
    expectTypeOf(app.Infra.logger()).toEqualTypeOf<Logger>();
    expectTypeOf(app.Infra.logger()).not.toBeAny();

    expectTypeOf(app.Infra.config).toEqualTypeOf<() => Promise<{ env: "prod" }>>();
    expectTypeOf(app.Infra.config()).resolves.toEqualTypeOf<{ env: "prod" }>();
    expectTypeOf(app.Infra.config()).not.toBeAny();
  });

  it("provider resolver namespaces carry imported + own-earlier entry types", () => {
    const Infra = createModule("Infra", (m) => m.single({ logger: (): Logger => ({ info() {} }) }));
    createModule("Data", { uses: [Infra] }, (m) =>
      m.single({ rows: () => new Map<string, string>([["1", "Ada"]]) }).single({
        userRepo: (r): UserRepo => {
          // imported module entry, exact type
          expectTypeOf(r.Infra.logger()).toEqualTypeOf<Logger>();
          expectTypeOf(r.Infra.logger()).not.toBeAny();
          // own earlier entry, exact type
          expectTypeOf(r.Data.rows()).toEqualTypeOf<Map<string, string>>();
          expectTypeOf(r.Data.rows()).not.toBeAny();
          return { find: (id) => r.Data.rows().get(id) ?? null };
        },
      }),
    );
  });

  it("the container view exposes namespaces plus lifecycle methods", () => {
    const Infra = createModule("Infra", (m) => m.single({ logger: (): Logger => ({ info() {} }) }));
    const app = createContainer({ parts: [Infra] });

    expectTypeOf(app.Infra).toEqualTypeOf<{ readonly logger: () => Logger }>();
    expectTypeOf(app.start).toEqualTypeOf<() => Promise<void>>();
    expectTypeOf(app.dispose).toEqualTypeOf<() => Promise<void>>();
    expectTypeOf(app.scope).toBeFunction();
  });

  it("createContainer accepts a config object and infers namespaces from parts", () => {
    const Infra = createModule("Infra", (m) => m.single({ logger: (): Logger => ({ info() {} }) }));

    const a = createContainer({ parts: [Infra] });
    expectTypeOf(a.Infra).toEqualTypeOf<{ readonly logger: () => Logger }>();

    const options: ContainerOptions = { onDisposeError() {} };
    const b = createContainer({ options: options, parts: [Infra] });
    expectTypeOf(b.Infra).toEqualTypeOf<{ readonly logger: () => Logger }>();

    const config: ContainerConfig<readonly [typeof Infra]> = { parts: [Infra] };
    const c = createContainer({ ...config });
    expectTypeOf(c.Infra).toEqualTypeOf<{ readonly logger: () => Logger }>();

    void function compileOnly() {
      const compose = createContainer;
      // @ts-expect-error parts is required
      createContainer({});
      // @ts-expect-error unknown option key is rejected
      createContainer({ options: { nope: true }, parts: [Infra] });
      // @ts-expect-error the variadic form was removed
      compose(Infra);
    };
  });

  it("override .with/.withAsync infer the original entry's value type", () => {
    const Infra = createModule("Infra", (m) =>
      m
        .single({ logger: (): Logger => ({ info() {} }) })
        .singleAsync({ config: async () => ({ env: "prod" as const }) }),
    );
    Infra.override((o) =>
      o.with({ logger: (): Logger => ({ info() {} }) }).withAsync({ config: async () => ({ env: "prod" as const }) }),
    );
    // The provider return types above must satisfy the original entry types;
    // a wrong return type here would be a type error caught by typecheck:test.
    expectTypeOf(Infra.override).toBeFunction();
  });

  it("module names: valid identifiers accepted, invalid literal names rejected", () => {
    const infra = createModule("infra", (m) => m.single({ logger: (): Logger => ({ info() {} }) }));
    const data2 = createModule("data2", (m) => m.single({ logger: (): Logger => ({ info() {} }) }));
    const $data = createModule("$data", (m) => m.single({ logger: (): Logger => ({ info() {} }) }));
    const _data = createModule("_data", (m) => m.single({ logger: (): Logger => ({ info() {} }) }));
    const app = createContainer({ parts: [infra, data2, $data, _data] });

    expectTypeOf(app.infra.logger()).toEqualTypeOf<Logger>();
    expectTypeOf(app.infra.logger()).not.toBeAny();
    expectTypeOf(app.data2.logger()).toEqualTypeOf<Logger>();
    expectTypeOf(app.data2.logger()).not.toBeAny();
    expectTypeOf(app.$data.logger()).toEqualTypeOf<Logger>();
    expectTypeOf(app.$data.logger()).not.toBeAny();
    expectTypeOf(app._data.logger()).toEqualTypeOf<Logger>();
    expectTypeOf(app._data.logger()).not.toBeAny();

    void function compileOnly() {
      // @ts-expect-error 'dispose' is a reserved view-method name
      createModule("dispose", (m) => m.single({ x: () => 1 }));
      // @ts-expect-error spaces are not valid module identifiers
      createModule("data 2", (m) => m.single({ x: () => 1 }));
      // @ts-expect-error module names cannot start with a digit
      createModule("2data", (m) => m.single({ x: () => 1 }));
      // @ts-expect-error hyphen is not valid in module identifiers
      createModule("data-name", (m) => m.single({ x: () => 1 }));
      // @ts-expect-error dot is not valid in module identifiers
      createModule("data.name", (m) => m.single({ x: () => 1 }));
      // @ts-expect-error empty string is not a valid module identifier
      createModule("", (m) => m.single({ x: () => 1 }));
    };
  });

  it("entry names: valid identifiers accepted, invalid literal names rejected", () => {
    const Entries = createModule("Entries", (m) =>
      m
        .single({ logger2: (): Logger => ({ info() {} }) })
        .single({ $logger: (): Logger => ({ info() {} }) })
        .single({ _logger: (): Logger => ({ info() {} }) }),
    );
    const app = createContainer({ parts: [Entries] });

    expectTypeOf(app.Entries.logger2()).toEqualTypeOf<Logger>();
    expectTypeOf(app.Entries.logger2()).not.toBeAny();
    expectTypeOf(app.Entries.$logger()).toEqualTypeOf<Logger>();
    expectTypeOf(app.Entries.$logger()).not.toBeAny();
    expectTypeOf(app.Entries._logger()).toEqualTypeOf<Logger>();
    expectTypeOf(app.Entries._logger()).not.toBeAny();

    void function compileOnly() {
      createModule("BadEntries", (m) => {
        // @ts-expect-error spaces are not valid entry identifiers
        m.single({ "user repo": () => 1 });
        // @ts-expect-error entry names cannot start with a digit
        m.singleAsync({ "2repo": async () => 1 });
        // @ts-expect-error hyphen is not valid in entry identifiers
        m.factory({ "user-repo": () => 1 });
        // @ts-expect-error dot is not valid in entry identifiers
        m.factoryAsync({ "user.repo": async () => 1 });
        // @ts-expect-error empty string is not a valid entry identifier
        m.scoped({ "": () => 1 });
        // @ts-expect-error spaces are not valid entry identifiers
        m.scopedAsync({ "user repo": async () => 1 });
        /* oxlint-disable unicorn/no-thenable -- these tests are about the reserved `then` */
        // @ts-expect-error 'then' is reserved: await would treat the namespace as a promise
        m.single({ then: () => 1 });
        // @ts-expect-error 'then' is reserved
        m.singleAsync({ then: async () => 1 });
        // @ts-expect-error 'then' is reserved
        m.factory({ then: () => 1 });
        // @ts-expect-error 'then' is reserved
        m.factoryAsync({ then: async () => 1 });
        // @ts-expect-error 'then' is reserved
        m.scoped({ then: () => 1 });
        // @ts-expect-error 'then' is reserved
        m.scopedAsync({ then: async () => 1 });
        /* oxlint-enable unicorn/no-thenable */
        // @ts-expect-error '__proto__' is reserved: a plain key sets the prototype instead of adding a key
        m.single({ __proto__: () => 1 });
        // @ts-expect-error '__proto__' is reserved, in the computed form too
        m.single({ ["__proto__"]: () => 1 });
        // @ts-expect-error 'toString' is reserved even for a provider without a resolver parameter
        m.single({ toString: () => "ok" });
        // @ts-expect-error 'toLocaleString' is reserved
        m.singleAsync({ toLocaleString: async () => "ok" });
        // @ts-expect-error 'valueOf' is reserved
        m.scoped({ valueOf: () => 1 });
        // @ts-expect-error 'constructor' is reserved
        m.scopedAsync({ constructor: async () => 1 });
        // @ts-expect-error 'hasOwnProperty' is reserved
        m.factory({ hasOwnProperty: () => true });
        // @ts-expect-error 'isPrototypeOf' is reserved
        m.factoryAsync({ isPrototypeOf: async () => true });
        // @ts-expect-error 'propertyIsEnumerable' is reserved even as a computed key
        m.single({ ["propertyIsEnumerable"]: () => true });
        return m;
      });
    };
  });

  it("each builder and override call registers exactly one entry", () => {
    const M = createModule("M", (m) => m.single({ a: () => 1 }).single({ b: () => 2 }));
    void function compileOnly() {
      createModule("Discarded", (m) => {
        // @ts-expect-error two entries: the call itself fails, even with its result discarded
        m.single({ a: () => 1, b: () => 2 });
        return m;
      });
      createModule("Mid", (m) =>
        m
          // @ts-expect-error two entries mid-chain: the call itself fails, the next one is fine
          .single({ a: () => 1, b: () => 2 })
          .single({ c: () => 3 }),
      );
      // @ts-expect-error two entries with options
      createModule("WithOptions", (m) => m.single({ a: () => 1, b: () => 2 }, { eager: true }));
      M.override((o) => {
        // @ts-expect-error two entries in one override call
        o.with({ a: () => 10, b: () => 20 });
        return o;
      });
      createModule("AfterBadOption", (m) =>
        m
          // @ts-expect-error a factory caches nothing: no eager; the call after it reports nothing
          .factory({ f: (_resolver) => 1 }, { eager: true })
          .single({ z: () => 1 }),
      );
    };
  });

  it("requires a single statically known, required entry name", () => {
    const name = "count";
    const M = createModule("M", (m) => m.single({ [name]: () => 1 }).single({ label: () => "ok" }));
    const app = createContainer({ parts: [M] });
    expectTypeOf<keyof typeof app.M>().toEqualTypeOf<"count" | "label">();
    expectTypeOf(app.M.label()).toEqualTypeOf<string>();

    void function compileOnly(
      key: "left" | "right",
      dynamic: string,
      providers: Record<string, () => number>,
      either: { left: () => number } | { right: () => number },
      optional: { count?: () => number },
      maybe: { count: () => number } | undefined,
      untyped: any,
    ) {
      createModule("Invalid", (m) => {
        m.single({ left: untyped });
        // @ts-expect-error a computed union key becomes a string index signature
        m.single({ [key]: () => 1 });
        // @ts-expect-error a dynamic key would mask later entries
        m.singleAsync({ [dynamic]: async () => 1 }).single({ label: () => "ok" });
        // @ts-expect-error a stored index signature would expose every string as an accessor
        m.single(providers);
        // @ts-expect-error a union of objects can register different names
        m.factory(either);
        // @ts-expect-error one untyped provider cannot hide the second key
        m.single({ left: untyped, right: () => 1 });
        // @ts-expect-error an optional key may be absent
        m.scoped(optional);
        // @ts-expect-error an optional provider must not turn the value type into never
        m.single(optional, {
          dispose: (value: string) => {
            value.toUpperCase();
          },
        });
        // @ts-expect-error the registration might be undefined
        m.single(maybe);
        // @ts-expect-error null is not a registration object
        m.single(null);
        // @ts-expect-error the entry must be callable
        m.single({ count: 1 });
        // @ts-expect-error an async registration requires a promise
        m.singleAsync({ count: () => 1 });
        return m;
      });
    };
  });

  it("rejects empty and opaque builder registrations before checking their options", () => {
    void function compileOnly() {
      const opaque: object = { count: () => 1 };
      const hidden: {} = { count: () => 1 };
      const close = (value: string) => {
        value.toUpperCase();
      };
      createModule("Invalid", (m) => {
        // @ts-expect-error a builder call requires an entry
        m.single({});
        // @ts-expect-error object hides the provider and its name
        m.single(opaque);
        // @ts-expect-error {} hides the provider even without options
        m.factory(hidden);
        // @ts-expect-error the hidden number provider cannot safely use a string disposer
        m.single(hidden, { dispose: close });
        // @ts-expect-error an explicit type argument cannot bypass the key check
        m.scoped<{}>({ count: () => 1 });
        return m;
      });
    };
  });

  it("rejects callable and constructible registrations even with one visible provider", () => {
    const callable = Object.assign((): number => 0, { count: () => 1 });
    const M = createModule("M", (m) => m.single({ count: callable }));
    void function compileOnly(
      constructible: (new () => object) & { count: () => number },
      abstractConstructor: (abstract new () => object) & { count: () => number },
      mixed: typeof callable | { count: () => number },
    ) {
      // @ts-expect-error a function cannot be the registration object
      createModule("Bad", (m) => m.single(callable));
      // @ts-expect-error a constructor is a function at runtime too
      createModule("Bad", (m) => m.scoped(constructible));
      // @ts-expect-error abstract classes are functions at runtime too
      createModule("Bad", (m) => m.single(abstractConstructor));
      // @ts-expect-error one member of the union is callable
      createModule("Bad", (m) => m.factory(mixed));
      // @ts-expect-error overrides use the same registration object contract
      M.override((o) => o.with(callable));
      // @ts-expect-error a constructor cannot be an override object
      M.override((o) => o.with(constructible));
    };
  });

  it("checks the provider receiver against the registration object", () => {
    const stored = {
      name() {
        return this.name.name;
      },
    };
    const M = createModule("M", (m) =>
      m
        .single(stored)
        .single({
          price(this: { price(): number }) {
            return this.price.name.length;
          },
        })
        .single({
          receiver() {
            return this;
          },
        })
        .singleAsync({
          async total(this: void) {
            return 1;
          },
        }),
    );
    M.override((o) =>
      o.with(stored).with({
        price(this: { price(): number }) {
          return 2;
        },
      }),
    );
    const app = createContainer({ parts: [M] });
    expectTypeOf(app.M.name()).toEqualTypeOf<string>();
    expectTypeOf(app.M.price()).toEqualTypeOf<number>();
    expectTypeOf(app.M.receiver()).toEqualTypeOf<object>();
    expectTypeOf(app.M.total()).resolves.toEqualTypeOf<number>();

    void function compileOnly(unbound: (this: undefined) => undefined) {
      const invalid = {
        price(this: { cents: number }) {
          return this.cents;
        },
      };
      const invalidAsync = {
        async total(this: { cents: number }) {
          return this.cents;
        },
      };
      // @ts-expect-error the registration has no cents field
      createModule("Bad", (m) => m.single(invalid));
      // @ts-expect-error a provider requiring undefined cannot receive the registration object
      createModule("Bad", (m) => m.single({ unbound }));
      createModule("Bad", (m) =>
        m.factory({
          price(r) {
            // @ts-expect-error an implicit receiver cannot supply arbitrary entries
            return this.missing?.(r);
          },
        }),
      );
      createModule("Bad", (m) =>
        m.singleAsync({
          async total(r) {
            // @ts-expect-error async methods cannot access arbitrary entries through this
            return this.missing?.(r);
          },
        }),
      );
      // @ts-expect-error asynchronous providers have the same receiver requirement
      createModule("Bad", (m) => m.scopedAsync(invalidAsync));
      // @ts-expect-error the replacement object must satisfy the receiver
      M.override((o) => o.with(invalid));
      // @ts-expect-error the asynchronous replacement has no cents field either
      M.override((o) => o.withAsync(invalidAsync));
    };
  });

  it("accepts single-signature mocks with properties and constructors", () => {
    interface Mock {
      (): number;
      mockClear(): this;
    }
    interface ConstructableMock extends Mock {
      new (): object;
    }
    void function compileOnly(mock: Mock, constructable: ConstructableMock) {
      const M = createModule("M", (m) => m.single({ count: mock }).factory({ total: constructable }));
      M.override((o) => o.with({ count: constructable }).with({ total: mock }));
      const app = createContainer({ parts: [M] });
      expectTypeOf(app.M.count()).toEqualTypeOf<number>();
      expectTypeOf(app.M.count()).not.toBeAny();
      expectTypeOf(app.M.total()).toEqualTypeOf<number>();
      expectTypeOf(app.M.total()).not.toBeAny();
    };
  });

  it("infers the resolver overload through a single-signature wrapper", () => {
    function provide(source: object): number;
    function provide(source: string): string;
    function provide(source: object | string): number | string {
      return typeof source === "string" ? source : 1;
    }
    const M = createModule("M", (m) => m.single({ count: (r) => provide(r) }).factory({ mock: vi.fn(() => 1) }));
    const app = createContainer({ parts: [M] });
    expectTypeOf(app.M.count()).toEqualTypeOf<number>();
    expectTypeOf(app.M.count()).not.toBeAny();
    expectTypeOf(app.M.mock()).toEqualTypeOf<number>();
    void function compileOnly() {
      // @ts-expect-error the last overload returns string but the resolver overload returns number
      createModule("Invalid", (m) => m.single({ count: provide }));
      // @ts-expect-error a matching overload alone cannot guarantee the override's value
      M.override((o) => o.with({ count: provide }));
    };
  });

  it("rejects overloads even when their last signatures match or carry mock properties", () => {
    interface RepeatedOverload {
      (resolver: object): number;
      (source: string): string;
      (source: string): string;
    }
    interface AsyncMock {
      (resolver: object): Promise<string>;
      (source: unknown): Promise<number>;
      mockClear(): this;
    }
    void function compileOnly(repeated: RepeatedOverload, mock: AsyncMock) {
      // @ts-expect-error the matching final signatures hide the resolver overload
      createModule("Invalid", (m) => m.factory({ value: repeated }));
      // @ts-expect-error a mock can have multiple call signatures too
      createModule("Invalid", (m) => m.singleAsync({ total: mock }));
      const M = createModule("M", (m) => m.singleAsync({ total: async () => 1 }));
      // @ts-expect-error the resolver selects the string overload
      M.override((o) => o.withAsync({ total: mock }));
    };
  });

  it("rejects overloads even when the resolver overload returns any or never", () => {
    interface OverloadedProvider<Result> {
      (resolver: object): Result;
      (source: string): number;
    }
    void function compileOnly(provide: OverloadedProvider<any>, fail: OverloadedProvider<never>) {
      // @ts-expect-error an any return must not be mistaken for the signature marker
      createModule("Invalid", (m) => m.single({ count: provide }));
      // @ts-expect-error never is assignable to the marker but is not the marker itself
      createModule("Invalid", (m) => m.single({ count: fail }));
    };
  });

  it("preserves generic return types when the provider has one known signature", () => {
    function register<T, P extends () => number>(provide: () => T, callback: P) {
      const M = createModule("M", (m) => m.single({ value: provide }).single({ count: () => callback() }));
      return createContainer({ parts: [M] });
    }
    const app = register(
      () => "ready" as const,
      () => 1,
    );
    expectTypeOf(app.M.value()).toEqualTypeOf<"ready">();
    expectTypeOf(app.M.value()).not.toBeAny();
    expectTypeOf(app.M.count()).toEqualTypeOf<number>();
    expectTypeOf(app.M.count()).not.toBeAny();
    void function compileOnly<P extends () => number>(callback: P) {
      // @ts-expect-error P may contain another overload with a different return type
      createModule("Invalid", (m) => m.single({ count: callback }));
    };
  });

  it("accepts generic async overrides across lifetimes", () => {
    function fakeable<T>(load: () => Promise<T>, fake: () => Promise<T>, close: (value: Awaited<T>) => void) {
      const M = createModule("M", (m) =>
        m.singleAsync({ value: load }, { dispose: close }).scopedAsync({ local: load }).factoryAsync({ fresh: load }),
      );
      const replacement = M.override((o) =>
        o
          .withAsync({ value: fake }, { dispose: close })
          .withAsync({ local: fake })
          .withAsync({ fresh: fake }, { disposeUnclaimed: close }),
      );
      return createContainer({ parts: [M, replacement] });
    }
    const app = fakeable(
      async () => 1,
      async () => 2,
      (value) => {
        value.toFixed();
      },
    );
    expectTypeOf(app.M.value).returns.toEqualTypeOf<Promise<number>>();
    expectTypeOf(app.M.value).returns.resolves.not.toBeAny();
  });

  it("preserves the promise type for a sync entry's override disposer", () => {
    const M = createModule("M", (m) => m.single({ value: async () => 1 }));
    M.override((o) =>
      o.with(
        { value: async () => 2 },
        {
          dispose: (value) => {
            expectTypeOf(value).toEqualTypeOf<Promise<number>>();
          },
        },
      ),
    );
  });

  it("uses the resolved async value for accessors and disposers", () => {
    void function compileOnly(nested: () => Promise<Promise<number>>, untyped: () => any) {
      const close = (value: number) => {
        value.toFixed();
      };
      const wrong = (_value: Promise<number>) => {};
      const M = createModule("M", (m) =>
        m
          .singleAsync({ value: nested }, { dispose: close })
          .scopedAsync({ local: nested }, { dispose: close })
          .factoryAsync({ fresh: nested }, { disposeUnclaimed: close })
          .singleAsync({ raw: untyped }),
      );
      const app = createContainer({ parts: [M] });
      expectTypeOf(app.M.value()).toEqualTypeOf<Promise<number>>();
      expectTypeOf(app.M.value()).resolves.not.toBeAny();
      expectTypeOf(app.M.raw()).toEqualTypeOf<Promise<unknown>>();
      expectTypeOf(app.M.raw()).resolves.not.toBeAny();
      M.override((o) => o.withAsync({ value: nested }, { dispose: close }));
      M.override((o) => o.withAsync({ value: async () => 42 }, { dispose: close }));
      // @ts-expect-error promise resolution unwraps the nested value before disposal
      createModule("Bad", (m) => m.singleAsync({ value: nested }, { dispose: wrong }));
      // @ts-expect-error override disposers receive the resolved number too
      M.override((o) => o.withAsync({ value: nested }, { dispose: wrong }));
      // @ts-expect-error an unrelated result cannot replace a nested numeric provider
      M.override((o) => o.withAsync({ value: async () => "wrong" }));
    };
  });

  it("checks generic results against the actual resolver before accepting a disposer", () => {
    function names<T extends object>(source: T): (keyof T)[] {
      const keys: (keyof T)[] = [];
      for (const key in source) keys.push(key);
      return keys;
    }
    const stored = { names };
    const storedAsync = {
      async asyncNames<T extends object>(source: T) {
        return names(source);
      },
    };
    const M = createModule("M", (m) =>
      m
        .single({ names })
        .scoped({ copy: stored.names })
        .singleAsync({ asyncNames: storedAsync.asyncNames })
        .factoryAsync({ wrapped: (r) => storedAsync.asyncNames(r) }),
    );
    const app = createContainer({ parts: [M] });
    expectTypeOf(app.M.names()).toEqualTypeOf<"M"[]>();
    expectTypeOf(app.M.copy()).toEqualTypeOf<"M"[]>();
    expectTypeOf(app.M.asyncNames()).resolves.toEqualTypeOf<"M"[]>();
    expectTypeOf(app.M.wrapped()).resolves.toEqualTypeOf<"M"[]>();
    void function compileOnly() {
      const dispose = (values: number[]) => {
        values[0]?.toFixed();
      };
      // @ts-expect-error the stored generic's inferred never[] cannot describe the resolver's keys
      createModule("Bad", (m) => m.single(stored));
      // @ts-expect-error a number[] disposer cannot receive the module names
      createModule("Bad", (m) => m.scoped(stored, { dispose }));
      // @ts-expect-error the asynchronous result must also agree with the resolver
      createModule("Bad", (m) => m.singleAsync(storedAsync, { dispose }));
    };
  });

  it("requires a visible override key of the right mode", () => {
    const M = createModule("M", (m) => m.single({ count: () => 1 }).singleAsync({ total: async () => 2 }));
    void function compileOnly(optional: { count?: () => number }) {
      const wrong: object = { count: () => "wrong" };
      const wrongAsync: object = { total: async () => "wrong" };
      // @ts-expect-error an opaque object hides the wrong return type
      M.override((o) => o.with(wrong));
      // @ts-expect-error the async override must expose its key too
      M.override((o) => o.withAsync(wrongAsync));
      // @ts-expect-error an empty override has no key
      M.override((o) => o.with({}));
      // @ts-expect-error an empty async override has no key
      M.override((o) => o.withAsync({}));
      // @ts-expect-error an optional key might be absent
      M.override((o) => o.with(optional));
      // @ts-expect-error an explicit empty type cannot bypass the provider check
      M.override((o) => o.with<{}>({ count: () => "wrong" }));
    };
  });

  it("requires a key and checks override disposers for untyped and throwing providers", () => {
    const M = createModule("M", (m) => m.single({ count: () => 1 }).singleAsync({ total: async () => 2 }));
    void function compileOnly(untyped: any, optional: { count?: any }, optionalAsync: { total?: any }) {
      // @ts-expect-error the registration may have no own key
      createModule("Invalid", (m) => m.single(optional));
      // @ts-expect-error the replacement key is optional
      M.override((o) => o.with(optional));
      // @ts-expect-error async replacements also require a key
      M.override((o) => o.withAsync(optionalAsync));
      // @ts-expect-error the original count still requires a number disposer
      M.override((o) => o.with({ count: untyped }, { dispose: (_value: string) => {} }));
      const fail = (): never => {
        throw new Error();
      };
      // @ts-expect-error a throwing provider still takes the original entry's disposer
      M.override((o) => o.with({ count: fail }, { dispose: (_value: string) => {} }));
    };
  });

  it("checks override options when a function returns any", () => {
    const M = createModule("M", (m) =>
      m
        .single({ count: () => 1 })
        .factory({ fresh: () => 1 })
        .singleAsync({ total: async () => 1 }),
    );
    void function compileOnly() {
      const provide = (_resolver: unknown) => JSON.parse("1");
      const provideAsync = async (_resolver: unknown) => JSON.parse("1");
      const dispose = (value: string) => {
        value.toUpperCase();
      };
      M.override((o) =>
        o.with(
          { count: provide },
          {
            dispose: (value) => {
              value.toFixed();
            },
          },
        ),
      );
      // @ts-expect-error count still requires a number disposer
      M.override((o) => o.with({ count: provide }, { dispose }));
      // @ts-expect-error Promise<any> must not disable the original entry's options
      M.override((o) => o.withAsync({ total: provideAsync }, { dispose }));
      // @ts-expect-error a factory cannot be eager
      M.override((o) => o.with({ fresh: provide }, { eager: true }));
    };
  });

  it("checks typed disposers after inferring resolver-dependent providers", () => {
    const close = (value: number) => {
      value.toFixed();
    };
    const M = createModule("M", (m) =>
      m
        .single({ seed: () => 1 })
        .single(
          {
            count: (r) => {
              expectTypeOf(r.M.seed()).toEqualTypeOf<number>();
              return r.M.seed() + 1;
            },
          },
          { dispose: close },
        )
        .scoped({ local: (r) => r.M.count() }, { dispose: close })
        .factoryAsync({ total: async (r) => r.M.count() + 1 }, { disposeUnclaimed: close }),
    );
    M.override((o) =>
      o
        .with({ count: (r) => r.M.seed() }, { dispose: close })
        .withAsync({ total: async (r) => r.M.count() }, { disposeUnclaimed: close }),
    );
    const app = createContainer({ parts: [M] });
    expectTypeOf(app.M.count()).toEqualTypeOf<number>();
    expectTypeOf(app.M.count()).not.toBeAny();
    expectTypeOf(app.M.total()).resolves.toEqualTypeOf<number>();
    expectTypeOf(app.M.total()).resolves.not.toBeAny();

    void function compileOnly() {
      createModule("Invalid", (m) =>
        m
          .single({ seed: () => 1 })
          // @ts-expect-error the disposer must accept the provider's string
          .single({ label: (r) => r.Invalid.seed().toString() }, { dispose: close }),
      );
      // @ts-expect-error a resolver-dependent factory still cannot be eager
      M.override((o) => o.withAsync({ total: async (r) => r.M.count() }, { eager: true }));
      // @ts-expect-error override disposers must still accept the registered value
      M.override((o) => o.with({ count: (r) => r.M.seed() }, { dispose: (_value: string) => {} }));
    };
  });

  it("each lifetime takes only its own options, on the builder and on overrides", () => {
    interface Db {
      query(sql: string): string;
    }
    const openDb = (): Db => ({ query: () => "" });

    const Infra = createModule("Infra", (m) =>
      m
        .single(
          { pool: openDb },
          {
            dispose: (pool) => {
              expectTypeOf(pool).toEqualTypeOf<Db>();
            },
            eager: true,
          },
        )
        .scoped(
          { tx: openDb },
          {
            dispose: (tx) => {
              expectTypeOf(tx).toEqualTypeOf<Db>();
            },
          },
        )
        .factoryAsync(
          { conn: async () => openDb() },
          {
            disposeUnclaimed: (conn) => {
              expectTypeOf(conn).toEqualTypeOf<Db>();
            },
          },
        ),
    );

    Infra.override((o) =>
      o
        .with(
          { pool: openDb },
          {
            dispose: (pool) => {
              expectTypeOf(pool).toEqualTypeOf<Db>();
            },
            eager: true,
          },
        )
        .with(
          { tx: openDb },
          {
            dispose: (tx) => {
              expectTypeOf(tx).toEqualTypeOf<Db>();
            },
          },
        )
        .withAsync(
          { conn: async () => openDb() },
          {
            disposeUnclaimed: (conn) => {
              expectTypeOf(conn).toEqualTypeOf<Db>();
            },
          },
        ),
    );

    void function compileOnly() {
      createModule("BadOptions", (m) => {
        // @ts-expect-error a factory never disposes what it handed out: no dispose
        m.factory({ f: openDb }, { dispose: () => {} });
        // @ts-expect-error a factory caches nothing: no eager
        m.factoryAsync({ fa: async () => openDb() }, { eager: true });
        // @ts-expect-error disposeUnclaimed is factory-only
        m.scoped({ s: openDb }, { disposeUnclaimed: () => {} });
        // @ts-expect-error a scoped entry has no scope at boot: no eager
        m.scopedAsync({ sa: async () => openDb() }, { eager: true });
        // @ts-expect-error disposeUnclaimed is factory-only
        m.single({ x: openDb }, { disposeUnclaimed: () => {} });
        return m;
      });
      // @ts-expect-error a factory override takes disposeUnclaimed, not dispose
      Infra.override((o) => o.withAsync({ conn: async () => openDb() }, { dispose: () => {} }));
      // @ts-expect-error eager needs a singleton original
      Infra.override((o) => o.with({ tx: openDb }, { eager: true }));
      // @ts-expect-error disposeUnclaimed is factory-only
      Infra.override((o) => o.with({ pool: openDb }, { disposeUnclaimed: () => {} }));
    };
  });

  it("isFrameworkError narrows like instanceof DIError", () => {
    const caught: unknown = new DIError("x");
    if (isFrameworkError(caught)) expectTypeOf(caught).toEqualTypeOf<DIError>();
  });
});
