import { expect } from "vitest";

import type { LanguageServer } from "./language-server";

export async function expectEntryRename(
  languageServer: LanguageServer,
  entryName: string,
  references: [fileName: string, source: string, snippet: string][],
) {
  const newText = "renamedEntry";
  const expectedEdits = references.map(([fileName, source, snippet]) => {
    const snippetStart = source.indexOf(snippet);
    expect(snippetStart, snippet).toBeGreaterThanOrEqual(0);
    expect(source.lastIndexOf(snippet), snippet).toBe(snippetStart);
    expect(snippet).toContain(entryName);
    const start = snippetStart + snippet.indexOf(entryName);
    return { fileName, start, length: entryName.length, newText };
  });

  for (const { fileName, start, length } of expectedEdits) {
    expect(await languageServer.renameTarget(fileName, start)).toEqual({ fileName, start, length });
    const actualEdits = await languageServer.renameEdits(fileName, start, newText);
    expect(actualEdits).toHaveLength(expectedEdits.length);
    expect(actualEdits).toEqual(expect.arrayContaining(expectedEdits));
  }
}
