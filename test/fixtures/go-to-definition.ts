// Fixture for test/runs/editor-support.test.ts: each `// definition:` and
// `// override key:` marker names the entry whose registration line
// go-to-definition must reach.
import { createContainer, createModule } from "../../src";

class Logger {}

const Infra = createModule("Infra", (m) =>
  m.single({ logger: (): Logger => new Logger() }).singleAsync({ database: async () => ({ url: "x" }) }),
);

const closeSession = (_logger: Logger): void => {};

const Data = createModule(
  "Data",
  { uses: [Infra] },
  (m) =>
    m
      .scoped({ repository: (r) => ({ logger: r.Infra.logger() }) }) // definition: logger
      .factory({ copy: (r) => r.Data.repository() }) // definition: repository
      .factoryAsync({ snapshot: async (r) => r.Data.copy() }) // definition: copy
      .scopedAsync({ session: async (r) => (await r.Data.snapshot()).logger }, { dispose: closeSession }) // definition: snapshot
      .singleAsync({ report: async (r) => ({ database: await r.Infra.database() }) }), // definition: database
);

const app = createContainer({ parts: [Infra, Data] });

export const fromView = app.Infra.logger(); // definition: logger
export const fromAsyncView = app.Data.report(); // definition: report
export const fromScope = app.scope().Data.repository(); // definition: repository
export const fromNestedScope = app.scope().scope().Data.session(); // definition: session

export const fakeInfra = Infra.override((o) => o.with({ logger: () => new Logger() })); // override key: logger
export const fakeDatabase = Infra.override(
  (o) => o.withAsync({ database: async () => ({ url: "test" }) }), // override key: database
);
