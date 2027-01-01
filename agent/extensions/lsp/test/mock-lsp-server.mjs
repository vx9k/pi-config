// Minimal mock LSP server for client tests.
import { appendFileSync } from "node:fs";

let buffer = Buffer.alloc(0);
const docs = new Map();
const LOG = process.env.MOCK_LSP_LOG;
const PULL = process.env.MOCK_PULL === "1";

function record(msg) {
  if (!LOG) return;
  appendFileSync(LOG, `${JSON.stringify(msg)}\n`, "utf8");
}

process.stderr.write("mock-lsp ready\n");

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function handle(msg) {
  record(msg);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities: {
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          documentSymbolProvider: true,
          workspaceSymbolProvider: true,
          renameProvider: true,
          codeActionProvider: true,
          documentFormattingProvider: true,
          completionProvider: {},
          callHierarchyProvider: true,
          ...(PULL ? { diagnosticProvider: { interFileDependencies: true, workspaceDiagnostics: false } } : {}),
        },
        serverInfo: { name: "mock-lsp", version: "0.1.0" },
      },
    });
    return;
  }
  if (msg.method === "initialized") return;
  if (msg.method === "textDocument/didOpen") {
    const { uri, text } = msg.params.textDocument;
    docs.set(uri, text);
    send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: {
        uri,
        diagnostics: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
            severity: 2,
            code: "MOCK",
            source: "mock",
            message: "mock diagnostic",
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "textDocument/didChange") {
    const { uri } = msg.params.textDocument;
    docs.set(uri, msg.params.contentChanges[0].text);
    send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: {
        uri,
        diagnostics: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
            severity: 1,
            code: "MOCK2",
            source: "mock",
            message: "mock diagnostic updated",
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "textDocument/didClose") return;
  if (msg.method === "textDocument/didSave") return;
  if (msg.method === "textDocument/diagnostic") {
    const { uri } = msg.params.textDocument;
    const text = docs.get(uri) ?? "";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        kind: "full",
        resultId: "pull-1",
        items: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
            severity: 1,
            code: "PULL",
            source: "mock",
            message: text.includes("bad") ? "pull: bad" : "pull diagnostic",
          },
        ],
        relatedDocuments: {
          "file:///related.ts": {
            kind: "full",
            items: [
              {
                range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } },
                severity: 2,
                message: "related diagnostic",
              },
            ],
          },
        },
      },
    });
    return;
  }
  if (msg.method === "textDocument/prepareCallHierarchy") {
    const uri = msg.params.textDocument.uri;
    const item = {
      name: "main",
      kind: 12,
      uri,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
    };
    send({ jsonrpc: "2.0", id: msg.id, result: [item] });
    return;
  }
  if (msg.method === "callHierarchy/incomingCalls") {
    const item = msg.params.item;
    const range = { start: { line: 2, character: 0 }, end: { line: 2, character: 4 } };
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          from: { name: "caller", kind: 12, uri: "file:///caller.ts", range, selectionRange: range },
          fromRanges: [{ start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }],
        },
        { from: { ...item, name: "caller", uri: "file:///caller.ts" }, fromRanges: [range] },
      ],
    });
    return;
  }
  if (msg.method === "callHierarchy/outgoingCalls") {
    const range = { start: { line: 5, character: 2 }, end: { line: 5, character: 8 } };
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          to: { name: "callee", kind: 12, uri: "file:///callee.ts", range, selectionRange: range },
          fromRanges: [range],
        },
      ],
    });
    return;
  }
  if (msg.method === "shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }
  if (msg.method === "exit") {
    process.exit(0);
  }
  if (!msg.id) return;
  const uri = msg.params?.textDocument?.uri ?? "file:///tmp/unknown";
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } };
  let result = null;
  if (msg.method === "textDocument/hover") {
    result = { contents: { kind: "markdown", value: "**mock hover**" }, range };
  } else if (msg.method === "textDocument/definition" || msg.method === "textDocument/references") {
    result = [{ uri, range }];
  } else if (msg.method === "textDocument/documentSymbol") {
    result = [{ name: "docSymbol", kind: 12, range, selectionRange: range }];
  } else if (msg.method === "workspace/symbol") {
    result = [{ name: `sym:${msg.params.query}`, kind: 13, location: { uri, range } }];
  } else if (msg.method === "textDocument/rename") {
    result = { changes: { [uri]: [{ range, newText: msg.params.newName }] } };
  } else if (msg.method === "textDocument/formatting") {
    result = [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "// fmt\n" }];
  } else if (msg.method === "textDocument/completion") {
    result = { isIncomplete: false, items: [{ label: "alpha", kind: 3, detail: "mock" }] };
  } else if (msg.method === "textDocument/codeAction") {
    result = [{ title: "Mock fix", kind: "quickfix", isPreferred: true }];
  }
  send({ jsonrpc: "2.0", id: msg.id, result });
}

function drain() {
  while (true) {
    const idx = buffer.indexOf("\r\n\r\n");
    if (idx === -1) return;
    const headers = buffer.subarray(0, idx).toString("ascii").split("\r\n");
    const lenHeader = headers.find((h) => h.toLowerCase().startsWith("content-length:"));
    if (!lenHeader) {
      process.exit(2);
    }
    const len = Number(lenHeader.split(":")[1].trim());
    if (buffer.length < idx + 4 + len) return;
    const body = buffer.subarray(idx + 4, idx + 4 + len).toString("utf8");
    buffer = buffer.subarray(idx + 4 + len);
    try {
      handle(JSON.parse(body));
    } catch (err) {
      process.stderr.write(`mock error: ${err}\n`);
    }
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  drain();
});
process.stdin.on("end", () => process.exit(0));
