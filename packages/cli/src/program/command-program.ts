import type { Config } from "@evjs/ev/config";
import type { CliFlags } from "@evjs/ev/plugin";
import { Command, CommanderError } from "commander";
import {
  type BundleAnalysisActions,
  registerAnalyzeCommand,
} from "../commands/analyze/command.js";
import {
  formatInspectCommandErrorJson,
  type InspectCommandOptions,
  type InspectCommandResult,
} from "../commands/inspect/command.js";
import type { DefaultBundlerConfig } from "../config/load.js";
import { parseCliFlags } from "./options.js";

type FrameworkCommand = (
  config: Config<DefaultBundlerConfig> | undefined,
  options: { cwd: string; flags: CliFlags },
) => Promise<void>;

type ConfigLoader = (
  cwd: string,
  context?: { onDependency(file: string): void },
) => Promise<Config<DefaultBundlerConfig> | undefined>;

type DevFrameworkCommand = (
  config: Config<DefaultBundlerConfig> | undefined,
  options: {
    cwd: string;
    flags: CliFlags;
    loadConfig: ConfigLoader;
    /**
     * `false` when the user passed `--no-shortcuts`. `undefined` otherwise, so
     * the user's `ev.config.ts` → `dev.cliShortcuts` is authoritative.
     */
    cliShortcuts?: false;
  },
) => Promise<void>;

export interface CliProgramDependencies {
  version: string;
  cwd(): string;
  loadConfig: ConfigLoader;
  dev: DevFrameworkCommand;
  build: FrameworkCommand;
  analysis: BundleAnalysisActions;
  prepare: FrameworkCommand;
  inspect(options: InspectCommandOptions): Promise<InspectCommandResult>;
  writeStdout(output: string): void;
  writeStderr(output: string): void;
  reportError(summary: string, error: unknown): void;
}

export interface EvCliBeforeCommandContext {
  readonly command: string | undefined;
  readonly args: readonly string[];
  readonly argv: readonly string[];
  readonly cwd: string;
}

export interface EvCliInterceptContext extends EvCliBeforeCommandContext {
  readonly command: string;
  /** Execute the core EVJS CLI without re-running extensions. */
  runCore(argv?: readonly string[]): Promise<number>;
}

export interface EvCliSubcommandContext {
  readonly command: string;
  readonly args: readonly string[];
  readonly argv: readonly string[];
  readonly cwd: string;
  /** Execute the core EVJS CLI without re-running extensions. */
  runCore(argv?: readonly string[]): Promise<number>;
  writeStdout(output: string): void;
  writeStderr(output: string): void;
}

export interface EvCliSubcommand {
  readonly name: string;
  readonly description: string;
  run(context: EvCliSubcommandContext): Promise<number> | number;
}

export interface EvCliExtensions {
  /** Additional top-level commands registered alongside core EVJS commands. */
  readonly extraCommands?: readonly EvCliSubcommand[];
  /** Hook invoked before dispatching any CLI command. */
  readonly beforeCommand?: (
    context: EvCliBeforeCommandContext,
  ) => void | Promise<void>;
  /**
   * Optional hook invoked before dispatching a named command. Return a numeric
   * exit code to handle the command, or `undefined` to continue standard
   * Commander dispatch.
   */
  readonly interceptCommand?: (
    context: EvCliInterceptContext,
  ) => Promise<number | undefined> | number | undefined;
  /** Optional footer text appended to root `--help` output. */
  readonly helpFooter?: string;
}

export interface EvCliRunner {
  run(argv?: readonly string[]): Promise<number>;
}

const CORE_COMMAND_NAMES = new Set([
  "dev",
  "build",
  "analyze",
  "prepare",
  "inspect",
  "help",
]);

export function assertValidCliExtensions(extensions?: EvCliExtensions): void {
  if (!extensions?.extraCommands) return;
  const seen = new Set<string>();
  for (const command of extensions.extraCommands) {
    if (!command.name || command.name.startsWith("-")) {
      throw new Error(`[evjs] Invalid CLI subcommand name "${command.name}".`);
    }
    if (CORE_COMMAND_NAMES.has(command.name)) {
      throw new Error(
        `[evjs] Extra CLI command "${command.name}" conflicts with a core EVJS command.`,
      );
    }
    if (seen.has(command.name)) {
      throw new Error(`[evjs] Duplicate extra CLI command "${command.name}".`);
    }
    seen.add(command.name);
  }
}

export async function runCliProgram(
  argv: readonly string[],
  dependencies: CliProgramDependencies,
  extensions?: EvCliExtensions,
): Promise<number> {
  assertValidCliExtensions(extensions);

  let exitCode = 0;
  const fail = () => {
    exitCode = 1;
  };
  const runCommand = async (
    errorSummary: string,
    command: () => Promise<void>,
  ) => {
    try {
      await command();
    } catch (error) {
      dependencies.reportError(errorSummary, error);
      fail();
    }
  };
  const runCore = (coreArgv: readonly string[] = argv): Promise<number> =>
    runCliProgram(coreArgv, dependencies);

  const rawCommand = argv[2];
  const rawArgs = argv.slice(3);

  try {
    if (extensions?.beforeCommand) {
      await extensions.beforeCommand({
        command: rawCommand,
        args: rawArgs,
        argv,
        cwd: dependencies.cwd(),
      });
    }

    if (
      extensions?.interceptCommand &&
      rawCommand &&
      !rawCommand.startsWith("-") &&
      rawCommand !== "help"
    ) {
      const intercepted = await extensions.interceptCommand({
        command: rawCommand,
        args: rawArgs,
        argv,
        cwd: dependencies.cwd(),
        runCore,
      });
      if (intercepted !== undefined) {
        return intercepted;
      }
    }
  } catch (error) {
    dependencies.reportError("CLI failed", error);
    return 1;
  }

  const program = new Command()
    .name("ev")
    .description("CLI for the evjs framework")
    .version(dependencies.version)
    .exitOverride()
    .configureOutput({
      writeOut: dependencies.writeStdout,
      writeErr: dependencies.writeStderr,
    });

  if (extensions?.helpFooter) {
    program.addHelpText("after", `\n${extensions.helpFooter}\n`);
  }

  program
    .command("dev")
    .description("Start development server")
    .option("--no-shortcuts", "Disable interactive CLI keyboard shortcuts")
    .allowUnknownOption(true)
    .action(async (options: { shortcuts?: boolean }, command: Command) => {
      await runCommand("Failed to start dev server", async () => {
        const cwd = dependencies.cwd();
        const flags = parseCliFlags(command.args);
        // Only inject cliShortcuts when the user passed --no-shortcuts; leave it
        // absent otherwise so the user's ev.config.ts → dev.cliShortcuts wins.
        const devOptions: {
          cwd: string;
          flags: CliFlags;
          loadConfig: ConfigLoader;
          cliShortcuts?: false;
        } = {
          cwd,
          flags,
          loadConfig: dependencies.loadConfig,
        };
        if (options.shortcuts === false) devOptions.cliShortcuts = false;
        await dependencies.dev(undefined, devOptions);
      });
    });

  program
    .command("build")
    .description("Build project for production")
    .allowUnknownOption(true)
    .action(async (_options: unknown, command: Command) => {
      await runCommand("Build failed", async () => {
        const cwd = dependencies.cwd();
        const flags = parseCliFlags(command.args);
        const config = await dependencies.loadConfig(cwd);
        await dependencies.build(config, { cwd, flags });
      });
    });

  registerAnalyzeCommand(program, dependencies, runCommand);

  program
    .command("prepare")
    .description("Generate .ev framework IR without running a bundler")
    .allowUnknownOption(true)
    .action(async (_options: unknown, command: Command) => {
      await runCommand("Prepare failed", async () => {
        const cwd = dependencies.cwd();
        const flags = parseCliFlags(command.args);
        const config = await dependencies.loadConfig(cwd);
        await dependencies.prepare(config, { cwd, flags });
      });
    });

  program
    .command("inspect")
    .description("Inspect evjs framework discovery without running a bundler")
    .option("--json", "Print machine-readable JSON")
    .action(async (options: { json?: boolean }) => {
      try {
        const result = await dependencies.inspect({
          cwd: dependencies.cwd(),
          json: Boolean(options.json),
        });
        dependencies.writeStdout(result.output);
        if (result.exitCode !== 0) fail();
      } catch (error) {
        if (options.json) {
          dependencies.writeStdout(formatInspectCommandErrorJson(error));
        } else {
          dependencies.reportError("Inspect failed", error);
        }
        fail();
      }
    });

  for (const extraCommand of extensions?.extraCommands ?? []) {
    program
      .command(extraCommand.name)
      .description(extraCommand.description)
      .helpOption(false)
      .allowUnknownOption(true)
      .allowExcessArguments(true)
      .action(async (_options: unknown, command: Command) => {
        try {
          const args =
            rawCommand === extraCommand.name ? rawArgs : command.args;
          exitCode = await extraCommand.run({
            command: extraCommand.name,
            args,
            argv,
            cwd: dependencies.cwd(),
            runCore,
            writeStdout: dependencies.writeStdout,
            writeStderr: dependencies.writeStderr,
          });
        } catch (error) {
          dependencies.reportError(
            `Command "${extraCommand.name}" failed`,
            error,
          );
          fail();
        }
      });
  }

  try {
    await program.parseAsync([...argv]);
  } catch (error) {
    if (error instanceof CommanderError) {
      return error.exitCode;
    }
    dependencies.reportError("CLI failed", error);
    return 1;
  }

  return exitCode;
}
