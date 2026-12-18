import { API, formatDiagnostics } from "typescript/sync";

const api = new API();
try {
  const { fileNames, options, errors } = api.parseJsonConfigFileContent(
    {
      compilerOptions: {
        module: "ESNext",
        moduleResolution: "Bundler",
        target: "ESNext",
        strict: true,
        types: ["node"],
      },
      include: ["packages/*/esm/**/*.d.ts", "packages/*/dist/**/*.d.ts"],
    },
    { configDirectory: process.cwd() },
  );
  const program = api.createProgram(fileNames, options);
  try {
    // Resolve imports normally, but report declaration errors in evjs packages
    // independently of diagnostics inside third-party declarations.
    const diagnostics = [
      ...errors,
      ...program.getGlobalDiagnostics(),
      ...program.getProgramDiagnostics(),
      ...program.getSyntacticDiagnostics(fileNames),
      ...program.getSemanticDiagnostics(fileNames),
    ];
    if (diagnostics.length) {
      console.error(formatDiagnostics(diagnostics, api));
      process.exitCode = 1;
    } else {
      console.log(`Checked ${fileNames.length} evjs declaration files.`);
    }
  } finally {
    program.dispose();
  }
} finally {
  api.close();
}
