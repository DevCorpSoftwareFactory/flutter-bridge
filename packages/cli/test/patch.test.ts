import { describe, expect, it } from "vitest";
import { patchMain } from "../src/patch.js";

describe("patchMain", () => {
  it("inserts the call after WidgetsFlutterBinding.ensureInitialized", () => {
    const source = `import 'package:flutter/material.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const App());
}
`;
    const result = patchMain(source);
    expect(result.changed).toBe(true);
    expect(result.content).toContain("import 'dev_bridge.dart';");
    expect(result.content).toMatch(/ensureInitialized\(\);\n  initDevBridge\(\);\n  runApp/);
  });

  it("inserts after a multiline runApp when there is no ensureInitialized", () => {
    const source = `import 'package:flutter/material.dart';

void main() {
  runApp(
    const App(
      title: 'x',
    ),
  );
}
`;
    const result = patchMain(source);
    expect(result.changed).toBe(true);
    expect(result.content).toMatch(/\);\n\s*initDevBridge\(\);/);
    expect(result.content.indexOf("initDevBridge();")).toBeGreaterThan(result.content.indexOf("runApp("));
  });

  it("is idempotent", () => {
    const source = `void main() {
  WidgetsFlutterBinding.ensureInitialized();
  initDevBridge();
  runApp(const App());
}
`;
    const result = patchMain(source);
    expect(result.changed).toBe(false);
    expect(result.reason).toBe("already initialized");
  });

  it("does not touch a file without a known anchor", () => {
    const source = "void main() {}\n";
    const result = patchMain(source);
    expect(result.changed).toBe(false);
    expect(result.reason).toContain("no anchor");
    expect(result.content).toBe(source);
  });

  it("uses a package import when main is not beside the setup file", () => {
    const source = "void main() {\n  WidgetsFlutterBinding.ensureInitialized();\n  runApp(const App());\n}\n";
    const result = patchMain(source, { importLine: "import 'package:demo/dev_bridge.dart';" });
    expect(result.content).toContain("package:demo/dev_bridge.dart");
  });
});
