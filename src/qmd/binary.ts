import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export function expandHome(value: string, home = os.homedir()): string {
	return value.trim().replace(/^~(?=[\\/]|$)/, () => home);
}

export function isFile(candidate: string): boolean {
	try {
		return fs.statSync(candidate).isFile();
	} catch {
		return false;
	}
}

/** Compare two `vX.Y.Z` folder names, newest first. */
function newestFirst(a: string, b: string): number {
	const parts = (v: string) => v.replace(/^v/, '').split('.').map((n) => Number(n) || 0);
	const [x, y] = [parts(a), parts(b)];
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
	}
	return 0;
}

/** Global programs installed by managers whose shell startup hooks a desktop app never runs. */
export function versionManagerBins(homedir: string, env: NodeJS.ProcessEnv = process.env): string[] {
	const dirs: string[] = [];
	const versions = (root: string, ...suffix: string[]) => {
		try {
			for (const v of fs.readdirSync(root).filter((v) => /^v?\d/.test(v)).sort(newestFirst)) {
				dirs.push(path.join(root, v, ...suffix));
			}
		} catch {
			// Manager not installed.
		}
	};
	for (const fnm of new Set([
		env.FNM_DIR,
		path.join(homedir, '.local', 'share', 'fnm'),
		path.join(homedir, 'Library', 'Application Support', 'fnm'),
		path.join(homedir, '.fnm'),
	])) {
		if (!fnm) continue;
		dirs.push(path.join(fnm, 'aliases', 'default', 'bin'));
		versions(path.join(fnm, 'node-versions'), 'installation', 'bin');
	}
	versions(path.join(env.NVM_DIR || path.join(homedir, '.nvm'), 'versions', 'node'), 'bin');
	const nodenv = env.NODENV_ROOT || path.join(homedir, '.nodenv');
	dirs.push(
		env.PNPM_HOME || path.join(homedir, '.local', 'share', 'pnpm'),
		path.join(homedir, 'Library', 'pnpm'),
		path.join(env.VOLTA_HOME || path.join(homedir, '.volta'), 'bin'),
		path.join(env.ASDF_DATA_DIR || path.join(homedir, '.asdf'), 'shims'),
		path.join(env.MISE_DATA_DIR || path.join(homedir, '.local', 'share', 'mise'), 'shims'),
		path.join(env.N_PREFIX || path.join(homedir, 'n'), 'bin'),
		path.join(nodenv, 'shims')
	);
	versions(path.join(nodenv, 'versions'), 'bin');
	return dirs.filter((dir) => path.isAbsolute(dir));
}

export function unixBins(home: string, appleSilicon = process.platform === 'darwin' && process.arch === 'arm64'): string[] {
	return [
		path.join(home, '.local', 'bin'), path.join(home, '.cargo', 'bin'), path.join(home, '.bun', 'bin'),
		...(appleSilicon ? ['/opt/homebrew/bin', '/usr/local/bin'] : ['/usr/local/bin', '/opt/homebrew/bin']),
		'/usr/bin', '/bin',
	];
}

const win = path.win32;

function pathKey(env: NodeJS.ProcessEnv): string {
	return Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'Path';
}

export function windowsBins(home: string, env: NodeJS.ProcessEnv): string[] {
	const local = env.LOCALAPPDATA || win.join(home, 'AppData', 'Local');
	const roaming = env.APPDATA || win.join(home, 'AppData', 'Roaming');
	return [
		win.join(local, 'Programs', 'qmd'),
		win.join(roaming, 'npm'),
		win.join(home, '.bun', 'bin'),
		win.join(env.VOLTA_HOME || win.join(home, '.volta'), 'bin'),
		env.PNPM_HOME || win.join(local, 'pnpm'),
		...(env[pathKey(env)] ?? '').split(';').map((dir) => dir.replace(/^"|"$/g, '')),
		win.join(env.ProgramFiles || 'C:\\Program Files', 'nodejs'),
	].filter((dir) => win.isAbsolute(dir));
}

/** npm's .cmd and extensionless shims point to a JS package. Never execute shell text. */
export function windowsCommand(
	binary: string, args: string[], home: string, source: NodeJS.ProcessEnv,
	exists: (filename: string) => boolean = isFile
): { cmd: string; argv: string[]; env: NodeJS.ProcessEnv } {
	const bins = windowsBins(home, source);
	const resolved = win.isAbsolute(binary) ? binary : bins.map((dir) => win.join(dir, binary)).find(exists);
	if (!resolved) throw new Error('Could not find qmd. Set "Path to qmd" to an npm shim or .exe file.');
	const folder = win.dirname(resolved);
	const key = pathKey(source);
	const env = { ...source };
	for (const k of Object.keys(env)) if (k.toLowerCase() === 'path') delete env[k];
	env[key] = [...new Set([folder, ...bins])].join(';');
	if (/\.exe$/i.test(resolved)) return { cmd: resolved, argv: args, env };

	const node = [folder, ...bins].map((dir) => win.join(dir, 'node.exe')).find(exists);
	if (!node) throw new Error('The qmd npm package needs node.exe. Install Node.js or check your Path.');
	const packages = [
		win.join(folder, 'node_modules', '@tobilu', 'qmd'),
		win.join(folder, '..', '@tobilu', 'qmd'),
	];
	const entry = /\.m?js$/i.test(resolved) ? resolved
		: packages.flatMap((pkg) => [win.join(pkg, 'dist', 'cli', 'qmd.js'), win.join(pkg, 'bin', 'qmd')]).find(exists);
	if (!entry) throw new Error(`Could not find the qmd npm package for ${resolved}. Set "Path to qmd" to its qmd.js or .exe file.`);
	return { cmd: node, argv: [entry, ...args], env };
}
