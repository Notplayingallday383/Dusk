// @ts-nocheck
// `node` in dsh. Files and -e/-p run in the real /bin/node runtime, which sees
// the shell's cwd (the in-engine js-exec reports dsh's own cwd). `-c`,
// `--version`, `--help` and stdin stay on the in-engine js-exec implementation.
import type { Command, CommandContext, ExecResult } from '../../../vendor/just-bash/types';
import { nodeStubCommand } from '../../../vendor/just-bash/commands/js-exec/js-exec';
import { externalCommand } from './external-command';

const hostNode = externalCommand('node', '/bin/node');
const inEngineFlags = new Set(['-c', '-V', '--version', '--help', '-h', '-']);

export const nodeCommand: Command = {
  name: 'node',
  trusted: true,
  async execute(argv: string[], ctx: CommandContext): Promise<ExecResult> {
    const first = argv[0];
    if (first === undefined || inEngineFlags.has(first)) return nodeStubCommand.execute(argv, ctx);
    return hostNode.execute(argv, ctx);
  },
};
