/**
 * Builds an argv-safe spawn command. On Windows, `flutter` and `.bat`/`.cmd`
 * files need cmd.exe; passing them through `shell: true` would concatenate
 * arguments into a command string (Node warns about that).
 */
export function spawnCommand(bin: string, args: string[]): { command: string; args: string[] } {
  if (process.platform !== "win32") return { command: bin, args };
  const isBatch = /\.(bat|cmd)$/i.test(bin) || bin.toLowerCase() === "flutter";
  if (!isBatch) return { command: bin, args };
  return { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", bin, ...args] };
}
