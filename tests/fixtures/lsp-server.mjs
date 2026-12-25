// Minimal push-model language server for tests (like Pyright/gopls: diagnostics
// arrive via textDocument/publishDiagnostics). Lines containing "ERROR" or
// "WARN" produce diagnostics; navigation requests return canned answers.
let buf = Buffer.alloc(0);

function send(msg) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function publish(uri, text) {
  const diagnostics = [];
  text.split("\n").forEach((line, i) => {
    const e = line.indexOf("ERROR");
    if (e >= 0) diagnostics.push({ range: { start: { line: i, character: e }, end: { line: i, character: e + 5 } }, severity: 1, code: "E1", message: `bad thing on line ${i + 1}` });
    const w = line.indexOf("WARN");
    if (w >= 0) diagnostics.push({ range: { start: { line: i, character: w }, end: { line: i, character: w + 4 } }, severity: 2, message: "questionable" });
  });
  // Real servers often publish an empty set first, then the real result.
  send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics: [] } });
  setTimeout(() => send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics } }), 30);
}

const range = (line) => ({ start: { line, character: 0 }, end: { line, character: 3 } });

function handle(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case "initialize":
      return send({ id, result: { capabilities: { textDocumentSync: 1, definitionProvider: true, referencesProvider: true, hoverProvider: true, documentSymbolProvider: true } } });
    case "textDocument/didOpen":
      return publish(params.textDocument.uri, params.textDocument.text);
    case "textDocument/didChange":
      return publish(params.textDocument.uri, params.contentChanges[0].text);
    case "textDocument/definition":
      return send({ id, result: { uri: params.textDocument.uri, range: range(0) } });
    case "textDocument/references":
      return send({ id, result: [{ uri: params.textDocument.uri, range: range(0) }, { uri: params.textDocument.uri, range: range(params.position.line) }] });
    case "textDocument/hover":
      return send({ id, result: { contents: { kind: "markdown", value: `hover at ${params.position.line}:${params.position.character}` } } });
    case "textDocument/documentSymbol":
      return send({ id, result: [{ name: "Outer", kind: 5, range: range(0), selectionRange: range(0), children: [{ name: "inner", kind: 6, range: range(1), selectionRange: range(1) }] }] });
    case "shutdown":
      return send({ id, result: null });
    case "exit":
      return process.exit(0);
    default:
      if (id !== undefined && method) send({ id, result: null });
  }
}

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf("\r\n\r\n");
    if (sep < 0) return;
    const len = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, sep).toString())?.[1]);
    if (buf.length < sep + 4 + len) return;
    const body = buf.subarray(sep + 4, sep + 4 + len).toString("utf8");
    buf = buf.subarray(sep + 4 + len);
    handle(JSON.parse(body));
  }
});
