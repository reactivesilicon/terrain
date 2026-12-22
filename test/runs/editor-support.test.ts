import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { expectEntryRename } from "../expect-entry-rename";
import { LanguageServer } from "../language-server";

const fixturePath = resolve(__dirname, "../fixtures/go-to-definition.ts");
const fixtureText = readFileSync(fixturePath, "utf8");

// Served from memory: completions are asked inside an empty `{ }`, which is
// a type error, so this cannot live in the typechecked fixtures.
const completionsPath = resolve(__dirname, "../fixtures/override-completions.ts");
const completionsText = `import { createModule } from "../../src";
const M = createModule("M", (m) =>
  m.single({ cfg: () => 1 })
    .single({ logger: () => ({ info: () => 2 }) })
    .singleAsync({ database: async () => ({ read: () => 3 }) }),
);
M.override((o) => o.with({ /*with*/ }));
M.override((o) => o.withAsync({ /*withAsync*/ }));
M.override((o) => o.with({ logger: () => ({ /*logger*/ }) }));
M.override((o) => o.withAsync({ database: async () => ({ /*database*/ }) }));
`;

let languageServer: LanguageServer;

beforeAll(async () => {
  languageServer = await LanguageServer.start(resolve(__dirname, "../.."));
  languageServer.open(fixturePath, fixtureText);
  languageServer.open(completionsPath, completionsText);
});

afterAll(() => languageServer?.stop());

const markedLines = fixtureText
  .split("\n")
  .map((line) => line.match(/^(.*\.(\w+)\(.*)\/\/ definition: (\w+)$/))
  .filter((match): match is RegExpMatchArray => match !== null);

const overrideLines = [...fixtureText.matchAll(/^.*\/\/ override key: (\w+)$/gm)];

async function expectRegistration(position: number, entryName: string) {
  const registration = fixtureText.indexOf(`{ ${entryName}:`);
  expect(registration).toBeGreaterThanOrEqual(0);
  expect(await languageServer.definitions(fixturePath, position)).toEqual([
    { fileName: fixturePath, start: registration + 2, length: entryName.length },
  ]);
}

describe("go-to-definition on accessors", () => {
  it("the fixture has marked accessors and no type errors", async () => {
    expect(markedLines.length).toBe(9);
    expect(overrideLines).toHaveLength(2);
    expect(await languageServer.diagnosticMessages(fixturePath)).toEqual([]);
  });

  it.each(markedLines.map((match) => [match[2]!, match[3]!, match[0]!] as const))(
    "%s() lands on the registration of %s",
    async (accessorName, registeredEntry, markedLine) => {
      const position = fixtureText.indexOf(markedLine) + markedLine.lastIndexOf(`.${accessorName}(`) + 1;
      await expectRegistration(position, registeredEntry);
    },
  );

  it.each(overrideLines.map((match) => [match[1]!, match[0]!] as const))(
    "the override key %s lands on the entry it replaces",
    async (entryName, overrideLine) => {
      const position = fixtureText.indexOf(overrideLine) + overrideLine.indexOf(`{ ${entryName}:`) + 2;
      await expectRegistration(position, entryName);
    },
  );
});

describe("entry rename", () => {
  it("links the registration, imported accessor, view and override without renaming a returned property", async () => {
    await expectEntryRename(languageServer, "logger", [
      [fixturePath, fixtureText, "single({ logger:"],
      [fixturePath, fixtureText, "r.Infra.logger()"],
      [fixturePath, fixtureText, "app.Infra.logger()"],
      [fixturePath, fixtureText, "with({ logger:"],
    ]);
  });

  it("links an async registration, imported accessor and override", async () => {
    await expectEntryRename(languageServer, "database", [
      [fixturePath, fixtureText, "singleAsync({ database:"],
      [fixturePath, fixtureText, "r.Infra.database()"],
      [fixturePath, fixtureText, "withAsync({ database:"],
    ]);
  });

  it("links a scoped registration to its own module's accessor and the scope view", async () => {
    await expectEntryRename(languageServer, "repository", [
      [fixturePath, fixtureText, "scoped({ repository:"],
      [fixturePath, fixtureText, "r.Data.repository()"],
      [fixturePath, fixtureText, "app.scope().Data.repository()"],
    ]);
  });
});

describe("override completions", () => {
  it.each([
    ["with", ["cfg", "logger"]],
    ["withAsync", ["database"]],
  ])("%s offers the module's entries of its mode", async (method, entryNames) => {
    const position = completionsText.indexOf(`/*${method}*/`);
    const offered = await languageServer.completionNames(completionsPath, position);
    expect(offered.sort()).toEqual(entryNames);
  });

  it.each([
    ["logger", "info"],
    ["database", "read"],
  ])("offers only the resolved value's properties inside the %s provider", async (entry, property) => {
    const position = completionsText.indexOf(`/*${entry}*/`);
    expect(await languageServer.completionNames(completionsPath, position)).toEqual([property]);
  });
});
