import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The compiler's JavaScript API has no go-to-definition or rename, so the
// editor tests talk to the language server that editors run.
export const compilerPath = resolve(__dirname, "../node_modules/.bin/tsrs");

export interface TextSpan {
  fileName: string;
  start: number;
  length: number;
}
export interface RenameEdit extends TextSpan {
  newText: string;
}

interface Position {
  line: number;
  character: number;
}
interface Range {
  start: Position;
  end: Position;
}
interface Message {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message: string };
}
interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

const HEADER_END = "\r\n\r\n";

function positionAt(text: string, offset: number): Position {
  const precedingLines = text.slice(0, offset).split("\n");
  return { line: precedingLines.length - 1, character: precedingLines.at(-1)!.length };
}

function offsetAt(text: string, { line, character }: Position): number {
  const precedingLines = text.split("\n").slice(0, line);
  return precedingLines.reduce((offset, precedingLine) => offset + precedingLine.length + 1, character);
}

export class LanguageServer {
  private readonly process;
  private readonly exited: Promise<void>;
  private readonly openTextByFileName = new Map<string, string>();
  private readonly pendingRequestsById = new Map<number, PendingRequest>();
  private unreadOutput = Buffer.alloc(0);
  private lastRequestId = 0;

  private constructor(workspaceDirectory: string) {
    this.process = spawn(compilerPath, ["--lsp", "--stdio"], {
      cwd: workspaceDirectory,
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.process.stdout.on("data", (chunk: Buffer) => this.readMessages(chunk));
    // A write to a server that has died also emits here; `exited` reports it.
    this.process.stdin.on("error", () => {});
    this.exited = new Promise((resolveExit) => {
      const rejectPendingRequests = (reason: string) => {
        for (const { reject } of this.pendingRequestsById.values()) reject(new Error(reason));
        this.pendingRequestsById.clear();
        resolveExit();
      };
      this.process.on("error", (error) => rejectPendingRequests(`Language server failed: ${error.message}`));
      this.process.on("exit", (code) => rejectPendingRequests(`Language server exited with code ${code}`));
    });
  }

  static async start(workspaceDirectory: string): Promise<LanguageServer> {
    const server = new LanguageServer(workspaceDirectory);
    await server.request("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(workspaceDirectory).href,
      capabilities: {},
    });
    server.send({ method: "initialized", params: {} });
    return server;
  }

  async stop(): Promise<void> {
    await this.request("shutdown");
    this.send({ method: "exit" });
    await this.exited;
  }

  open(fileName: string, text: string): void {
    this.openTextByFileName.set(fileName, text);
    this.send({
      method: "textDocument/didOpen",
      params: { textDocument: { uri: pathToFileURL(fileName).href, languageId: "typescript", version: 1, text } },
    });
  }

  async diagnosticMessages(fileName: string): Promise<string[]> {
    const report = await this.request<{ items: { message: string }[] }>("textDocument/diagnostic", {
      textDocument: { uri: pathToFileURL(fileName).href },
    });
    return report.items.map((diagnostic) => diagnostic.message);
  }

  async definitions(fileName: string, offset: number): Promise<TextSpan[]> {
    const locations = await this.requestAt<{ uri: string; range: Range }[] | null>(
      "textDocument/definition",
      fileName,
      offset,
    );
    return (locations ?? []).map(({ uri, range }) => this.spanOf(uri, range));
  }

  /** The name the editor would select for renaming, or undefined if it cannot be renamed. */
  async renameTarget(fileName: string, offset: number): Promise<TextSpan | undefined> {
    const target = await this.requestAt<Range | { range: Range } | null>(
      "textDocument/prepareRename",
      fileName,
      offset,
    );
    if (!target) return undefined;
    return this.spanOf(pathToFileURL(fileName).href, "range" in target ? target.range : target);
  }

  async renameEdits(fileName: string, offset: number, newName: string): Promise<RenameEdit[]> {
    const workspaceEdit = await this.requestAt<{
      changes?: Record<string, { range: Range; newText: string }[]>;
    } | null>("textDocument/rename", fileName, offset, { newName });
    return Object.entries(workspaceEdit?.changes ?? {}).flatMap(([uri, edits]) =>
      edits.map(({ range, newText }) => ({ ...this.spanOf(uri, range), newText })),
    );
  }

  async completionNames(fileName: string, offset: number): Promise<string[]> {
    const completions = await this.requestAt<{ items: { label: string }[] } | null>(
      "textDocument/completion",
      fileName,
      offset,
    );
    // Labels mark optional properties with a trailing "?".
    return (completions?.items ?? []).map((item) => item.label.replace(/\?$/, ""));
  }

  private spanOf(uri: string, range: Range): TextSpan {
    const fileName = fileURLToPath(uri);
    const text = this.textOf(fileName);
    const start = offsetAt(text, range.start);
    return { fileName, start, length: offsetAt(text, range.end) - start };
  }

  private textOf(fileName: string): string {
    return this.openTextByFileName.get(fileName) ?? readFileSync(fileName, "utf8");
  }

  private requestAt<Result>(method: string, fileName: string, offset: number, extraParams = {}): Promise<Result> {
    return this.request<Result>(method, {
      textDocument: { uri: pathToFileURL(fileName).href },
      position: positionAt(this.textOf(fileName), offset),
      ...extraParams,
    });
  }

  private request<Result>(method: string, params?: unknown): Promise<Result> {
    this.lastRequestId += 1;
    const id = this.lastRequestId;
    return new Promise<unknown>((resolveRequest, reject) => {
      this.pendingRequestsById.set(id, { resolve: resolveRequest, reject });
      this.send({ id, method, params });
    }) as Promise<Result>;
  }

  private send(message: Message): void {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    this.process.stdin.write(`Content-Length: ${Buffer.byteLength(body)}${HEADER_END}${body}`);
  }

  private readMessages(chunk: Buffer): void {
    this.unreadOutput = Buffer.concat([this.unreadOutput, chunk]);
    for (;;) {
      const headerLength = this.unreadOutput.indexOf(HEADER_END);
      if (headerLength === -1) return;
      const header = this.unreadOutput.toString("utf8", 0, headerLength);
      const bodyStart = headerLength + HEADER_END.length;
      const bodyEnd = bodyStart + Number(/Content-Length: (\d+)/i.exec(header)![1]);
      if (this.unreadOutput.length < bodyEnd) return;
      const message = JSON.parse(this.unreadOutput.toString("utf8", bodyStart, bodyEnd)) as Message;
      this.unreadOutput = this.unreadOutput.subarray(bodyEnd);
      this.receive(message);
    }
  }

  private receive({ id, method, params, result, error }: Message): void {
    if (id === undefined) return;
    if (method !== undefined) {
      // The server waits for answers to its own requests. Null means "no
      // setting"; workspace/configuration expects one per requested item.
      const requestedItems = (params as { items?: unknown[] } | undefined)?.items;
      this.send({ id, result: requestedItems?.map(() => null) ?? null });
      return;
    }
    const pendingRequest = this.pendingRequestsById.get(id);
    this.pendingRequestsById.delete(id);
    if (error) pendingRequest?.reject(new Error(error.message));
    else pendingRequest?.resolve(result);
  }
}
