export function toolCommand(file: string, args: readonly string[], platform = process.platform): [string, string[]] {
  if (platform !== 'win32') return [file, [...args]]
  // PowerShell resolves both native executables and .cmd launchers on PATH.
  const quoted = [file, ...args].map((value) => `'${value.replaceAll("'", "''")}'`).join(' ')
  return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `& ${quoted}; exit $LASTEXITCODE`]]
}
