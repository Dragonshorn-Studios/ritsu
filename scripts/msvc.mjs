// Runs a command inside the MSVC developer environment.
//
//   node scripts/msvc.mjs npm run tauri -- dev
//   npm run msvc -- cargo build
//
// Rust normally finds the Visual C++ tools on its own. This is for machines
// where that goes wrong because more than one Visual Studio installation
// exists: Rust picks the one with the highest version even when it is
// incomplete, and linking then fails with `LNK1104: cannot open file
// 'msvcrt.lib'`. Running inside the environment of a complete installation
// sidesteps the choice.
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';

const programFiles = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
const vswhere = path.join(
  programFiles,
  'Microsoft Visual Studio',
  'Installer',
  'vswhere.exe',
);

let installation;
try {
  installation = execFileSync(
    vswhere,
    [
      '-latest',
      '-products',
      '*',
      '-requires',
      'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
      '-property',
      'installationPath',
    ],
    { encoding: 'utf8' },
  )
    .trim()
    .split(/\r?\n/)[0];
} catch {
  // Fall through: no installation answers below.
}

if (!installation) {
  console.error(
    'No Visual Studio installation with the C++ tools was found. Install the "Desktop development with C++" workload first.',
  );
  process.exit(1);
}

const vcvars = path.join(installation, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
const command = process.argv.slice(2).join(' ');
if (!command) {
  console.error('usage: node scripts/msvc.mjs <command> [...args]');
  process.exit(1);
}

// `call` is needed because vcvars64.bat sets environment variables and would
// otherwise end the shell when it returns. The command line is passed
// verbatim: Node would otherwise quote it in a way cmd.exe cannot read.
const commandLine = `/d /s /c "call "${vcvars}" >nul && ${command}"`;
const result = spawnSync(process.env.ComSpec || 'cmd.exe', [commandLine], {
  stdio: 'inherit',
  windowsVerbatimArguments: true,
});
process.exit(result.status ?? 1);
