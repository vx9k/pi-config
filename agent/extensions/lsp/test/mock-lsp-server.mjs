// Minimal mock LSP server for client tests.
let buffer = Buffer.alloc(0);
const docs = new Map();

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function handle(msg) {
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
