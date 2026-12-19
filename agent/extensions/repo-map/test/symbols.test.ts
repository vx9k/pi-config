import assert from "node:assert/strict";
import { test } from "node:test";
import { adapterFor, builtinAdapter, maskNoise } from "../symbols.ts";

test("TypeScript adapter extracts top-level symbols, methods and imports", () => {
  const source = [
    "// comment with class Fake {",
    'import { readFile } from "node:fs";',
    'import type { Foo } from "./foo";',
    "",
    "export interface Options { verbose: boolean }",
    'export type Mode = "a" | "b";',
    'export const VERSION = "1";',
    "export class Runner {",
    "  private cache = new Map();",
    "  async run(input: string): Promise<void> {",
    "    const local = () => 1;",
    "  }",
    "}",
    "export async function main(args: string[]): Promise<number> {",
    "  return args.length;",
    "}",
    "",
  ].join("\n");
  const parsed = builtinAdapter.parse("src/app.ts", source);
  const names = parsed.symbols.map((symbol) => `${symbol.kind}:${symbol.name}`);
  assert.deepEqual(names, [
    "interface:Options",
    "type:Mode",
    "const:VERSION",
    "class:Runner",
    "method:run",
    "function:main",
  ]);
  assert.equal(parsed.symbols.find((symbol) => symbol.name === "run")?.container, "Runner");
  assert.deepEqual(parsed.imports, ["node:fs", "./foo"]);
  assert.equal(
    parsed.symbols.every((symbol) => !symbol.signature.includes("return")),
    true,
  );
  assert.equal(
    parsed.symbols.some((symbol) => symbol.name === "local"),
    false,
  );
});

test("Rust, Python and Go adapters handle their declarations", () => {
  const rustSource = [
    "use std::collections::HashMap;",
    "pub struct Store { items: HashMap<String, u32> }",
    "impl Store {",
    "  pub fn insert(&mut self, key: String) {}",
    "}",
    "pub async fn load(path: &str) -> Result<()> { Ok(()) }",
    "enum Mode { A, B }",
    "",
  ].join("\n");
  const rust = builtinAdapter.parse("src/lib.rs", rustSource);
  assert.deepEqual(rust.imports, ["std::collections::HashMap"]);
  assert.deepEqual(
    rust.symbols.map((symbol) => `${symbol.kind}:${symbol.name}`),
    ["struct:Store", "module:Store", "function:insert", "function:load", "enum:Mode"],
  );

  const pythonSource = [
    "import os",
    "from .models import User",
    "",
    "class Service:",
    "    def __init__(self, user: User):",
    "        pass",
    "    async def run(self):",
    "        return 1",
    "",
    "def main():",
    "    pass",
    "",
  ].join("\n");
  const python = builtinAdapter.parse("pkg/app.py", pythonSource);
  assert.deepEqual(python.imports, ["os", ".models"]);
  assert.deepEqual(
    python.symbols.map((symbol) => `${symbol.kind}:${symbol.name}`),
    ["class:Service", "method:__init__", "method:run", "function:main"],
  );

  const goSource = [
    "package main",
    'import "fmt"',
    "type Server struct{}",
    "func (s *Server) Start() {}",
    'func main() { fmt.Println("hi") }',
    "",
  ].join("\n");
  const go = builtinAdapter.parse("cmd/main.go", goSource);
  assert.deepEqual(go.imports, ["fmt"]);
  assert.deepEqual(
    go.symbols.map((symbol) => `${symbol.kind}:${symbol.name}`),
    ["type:Server", "function:Start", "function:main"],
  );
});

test("noise masking hides comments and strings without shifting lines", () => {
  const source = ['const a = "class Fake {";', "// function nope()", "/* struct Nope {} */", "real();", ""].join("\n");
  const masked = maskNoise(source, "c");
  assert.equal(masked.split("\n").length, source.split("\n").length);
  assert.equal(masked.includes("class Fake"), false);
  assert.equal(masked.includes("function nope"), false);
  assert.equal(masked.includes("struct Nope"), false);
  assert.equal(adapterFor("src/a.ts")?.id, "builtin");
  assert.equal(adapterFor("src/a.unknown"), undefined);
});
