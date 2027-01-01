// @ts-nocheck — vendored from just-bash (Apache-2.0), keep original strictness assumptions.
/**
 * whoami - print effective user name
 *
 * Usage: whoami
 *
 * In sandboxed environment, always returns "user".
 */

import type { Command, CommandContext, ExecResult } from "../../types.js";

async function whoamiExecute(
  _args: string[],
  ctx: CommandContext,
): Promise<ExecResult> {
  const user = ctx.env.get("USER") || ctx.env.get("LOGNAME") || "user";
  return { stdout: `${user}\n`, stderr: "", exitCode: 0 };
}

export const whoami: Command = {
  name: "whoami",
  execute: whoamiExecute,
};

import type { CommandFuzzInfo } from "../fuzz-flags-types.js";

export const flagsForFuzzing: CommandFuzzInfo = {
  name: "whoami",
  flags: [],
};
