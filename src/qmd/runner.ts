import { ChildProcess, execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QmdSettings } from '../types';
import { expandHome, isFile, unixBins, versionManagerBins, windowsBins, windowsCommand } from './binary';
import { parseCollections } from './config';
import { running, stopWindowsTree, waitForExit } from './process';

export interface QmdStatus {
	indexPath: string;
	docs: number;
	vectors: number;
	pending: number;
	orphaned: number; // vector chunks of notes no longer indexed
	updated: string;
}

export interface ExecOptions {
	signal?: AbortSignal;
	/** Timeout in ms; 0 means no limit. */
	timeoutMs?: number;
	/** While true, the timeout starts over and an abort releases the process instead of stopping it. */
	keepAlive?: () => boolean;
	/** Takes a process released by an abort; it runs on and its pipes are still drained. */
	onRelease?: (child: ChildProcess) => void;
}

const BACKGROUND_POLL_MS = 5000;
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, 'g');

export function stripAnsi(text: string): string {
	return text.replace(ANSI_ESCAPE, '');
}

function samePath(a: string, b: string): boolean {
	const real = (p: string) => {
		try {
			return fs.realpathSync(p);
		} catch {
			return path.resolve(p);
		}
	};
	return real(a) === real(b);
}

function realOrSelf(p: string): string {
	try {
		return fs.realpathSync(p);
	} catch {
		return p;
	}
}

export function abortError(): Error {
	const e = new Error('qmd command aborted');
	e.name = 'AbortError';
	return e;
}

function isNotFound(e: unknown): boolean {
	return (e as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/**
 * Runs the qmd CLI inside the project directory (the folder that contains `.qmd`),
 * which is what makes qmd use the vault's own index instead of the global one.
 */
export class QmdRunner {
	/** Set by verify(): why qmd must not be used right now, or null when all is well. */
	problem: string | null = null;
	/** Why the last verify() could not run `qmd status`, if it could not. */
	checkError: string | null = null;
	private cachedBinary: string | null = null;
	private disposed = false;
	private readonly flatpak = fs.existsSync('/.flatpak-info') || !!process.env.FLATPAK_ID;
	/** One canceller per exec() still running. */
	private running = new Set<() => void>();
	private stopping = new Map<ChildProcess, Promise<void>>();

	constructor(private getSettings: () => QmdSettings, private vaultPath: string) {}

	get projectDir(): string {
		return expandHome(this.getSettings().projectDir) || this.vaultPath;
	}

	get indexPath(): string {
		return path.join(this.projectDir, '.qmd', 'index.sqlite');
	}

	/** Path of the project-local qmd config, or null when the project has none. */
	configPath(): string | null {
		for (const name of ['index.yaml', 'index.yml']) {
			const candidate = path.join(this.projectDir, '.qmd', name);
			if (fs.existsSync(candidate)) return candidate;
		}
		return null;
	}

	resetBinary(): void {
		this.cachedBinary = null;
	}

	/** Plugin unload: stop every exec() and start no more processes. spawn() callers stop their own. */
	async dispose(): Promise<void> {
		this.disposed = true;
		this.running.forEach((cancel) => cancel());
		await Promise.all(this.stopping.values());
	}

	isRunning(child: ChildProcess): boolean {
		return running(child, this.isFlatpak());
	}

	/** Interrupt now, then escalate only if a one-off command ignores SIGINT. */
	stop(child: ChildProcess): Promise<void> {
		const prior = this.stopping.get(child);
		if (prior) return prior;
		this.kill(child);
		const done = waitForExit(this, child, 3000).finally(() => this.stopping.delete(child));
		this.stopping.set(child, done);
		return done;
	}

	isFlatpak(): boolean {
		return this.flatpak;
	}

	async resolveBinary(): Promise<string> {
		const configured = expandHome(this.getSettings().qmdBinaryPath);
		if (configured) return configured;
		if (this.cachedBinary) return this.cachedBinary;

		const isWindows = process.platform === 'win32';
		const homedir = os.homedir();
		if (isWindows) {
			const candidates = windowsBins(homedir, process.env)
				.flatMap((dir) => ['qmd.exe', 'qmd.cmd', 'qmd'].map((name) => path.join(dir, name)));
			const found = candidates.find(isFile);
			if (found) this.cachedBinary = found;
			return found || 'qmd.exe';
		}
		const lookup = (dirs: string[]) => dirs.map((dir) => path.join(dir, 'qmd')).find((candidate) => {
			if (!isFile(candidate)) return false;
			try {
				fs.accessSync(candidate, fs.constants.X_OK);
				return true;
			} catch {
				return false;
			}
		});
		const candidate = lookup(unixBins(homedir)) ?? lookup(versionManagerBins(homedir));
		if (candidate) {
			this.cachedBinary = candidate;
			return candidate;
		}

		// Flatpak has a different PATH on the host.
		try {
			let lookupBin = 'which';
			let lookupArgs = ['qmd'];
			if (this.isFlatpak()) {
				lookupBin = 'flatpak-spawn';
				lookupArgs = ['--host', 'which', 'qmd'];
			}
			const stdout = await new Promise<string>((resolve, reject) => {
				execFile(lookupBin, lookupArgs, { timeout: 3000 }, (error, out) => {
					if (error) reject(new Error(error.message));
					else resolve(out);
				});
			});
			const found = stdout.split(/\r?\n/)[0]?.trim();
			if (found) {
				this.cachedBinary = found;
				return found;
			}
		} catch {
			// lookup failed
		}

		// A later verify can pick up a newly installed binary.
		return 'qmd';
	}

	private async command(args: string[], watchBus = false) {
		const dir = this.projectDir;
		const configured = this.getSettings().qmdBinaryPath;
		const config = this.configPath();
		if (!config) {
			throw new Error(`No .qmd/index.yml in ${this.projectDir}. Run "qmd init" and "qmd collection add ." there, or fix the index location.`);
		}
		const binary = await this.resolveBinary();
		// A lookup can span a settings edit or deletion of the project config.
		// Never launch into a different working directory or fall back to the global index.
		if (this.disposed || dir !== this.projectDir || configured !== this.getSettings().qmdBinaryPath ||
			config !== this.configPath()) throw abortError();
		if (process.platform === 'win32') {
			const { cmd, argv, env } = windowsCommand(binary, args, os.homedir(), process.env);
			return { cmd, argv, options: { cwd: dir, env, windowsHide: true } };
		}

		if (this.isFlatpak()) {
			// The sandbox environment is not forwarded to the host, and --directory alone
			// leaves a stale PWD that qmd would read, so both are passed explicitly.
			const argv = ['--host'];
			if (watchBus) argv.push('--watch-bus');
			argv.push(`--directory=${dir}`, `--env=PWD=${dir}`, binary, ...args);
			return { cmd: 'flatpak-spawn', argv, options: {} };
		}

		const homedir = os.homedir();
		// qmd installed with npm starts with `#!/usr/bin/env node`, and the matching node
		// sits next to it (fnm, nvm), so the binary's own folder goes first.
		const binaryDirs = path.isAbsolute(binary) ? [path.dirname(binary), path.dirname(realOrSelf(binary))] : [];
		const extraPath = [...new Set([...binaryDirs, ...unixBins(homedir)])].join(path.delimiter);
		const env = {
			...process.env,
			PWD: dir,
			PATH: process.env.PATH ? `${extraPath}${path.delimiter}${process.env.PATH}` : extraPath,
		};
		return { cmd: binary, argv: args, options: { cwd: dir, env } };
	}

	/**
	 * Run a qmd command to completion and return its stdout. Aborting or timing out stops the process.
	 * While `keepAlive()` is true (a model is downloading), the timeout starts over and an abort
	 * hands the still-running process to `onRelease` instead of stopping it. A released process
	 * is polled even when active searches have no timeout, until its download ends or stalls.
	 */
	async exec(args: string[], opts: ExecOptions = {}): Promise<string> {
		if (opts.signal?.aborted) throw abortError();
		const child = await this.spawn(args);
		return new Promise<string>((resolve, reject) => {
			const out: Buffer[] = [];
			const err: Buffer[] = [];
			const timeoutMs = opts.timeoutMs ?? 60000;
			let stopped: Error | null = null;
			let released = false;
			let timer: number | null = null;
			const stop = (why: Error) => {
				if (stopped) return;
				stopped = why;
				if (timer !== null) window.clearTimeout(timer);
				void this.stop(child).then(() => finish(null));
			};
			const cancel = () => stop(abortError());
			this.running.add(cancel);
			const onTimeout = () => {
				if (opts.keepAlive?.()) timer = window.setTimeout(onTimeout, released ? BACKGROUND_POLL_MS : timeoutMs);
				else stop(new Error(`qmd ${args[0]} timed out`));
			};
			const onAbort = () => {
				if (stopped) return;
				if (!this.disposed && opts.onRelease && opts.keepAlive?.()) {
					// Even an unlimited search has no more work once the download finishes or stalls.
					released = true;
					out.length = err.length = 0;
					if (timer !== null) window.clearTimeout(timer);
					timer = window.setTimeout(onTimeout, BACKGROUND_POLL_MS);
					this.running.delete(cancel);
					opts.onRelease(child);
					reject(abortError());
				} else {
					cancel();
				}
			};
			if (timeoutMs > 0) timer = window.setTimeout(onTimeout, timeoutMs);
			opts.signal?.addEventListener('abort', onAbort, { once: true });
			// Released processes keep being drained, or a full pipe would block them.
			child.stdout?.on('data', (data: Buffer) => {
				if (!released) out.push(data);
			});
			child.stderr?.on('data', (data: Buffer) => {
				if (!released) err.push(data);
			});

			let finished = false;
			const finish = (code: number | null, spawnError?: Error) => {
				if (finished) return;
				finished = true;
				if (timer !== null) window.clearTimeout(timer);
				this.running.delete(cancel);
				opts.signal?.removeEventListener('abort', onAbort);
				if (released) return;
				if (stopped) return reject(stopped);
				if (spawnError) return reject(spawnError);
				if (code !== 0) {
					const message = stripAnsi(Buffer.concat(err).toString('utf8')).trim();
					return reject(new Error(message || `qmd ${args[0]} exited with code ${code}`));
				}
				resolve(Buffer.concat(out).toString('utf8'));
			};
			child.once('error', (e) => finish(null, e));
			child.once('close', (code) => finish(code));
			// An abort while the spawn was pending came before the listener above.
			if (this.disposed) cancel();
			else if (opts.signal?.aborted) onAbort();
		});
	}

	/** Start a qmd command and hand back the process. The caller must drain its pipes. */
	async spawn(args: string[], opts: { watchBus?: boolean } = {}): Promise<ChildProcess> {
		if (this.disposed) throw abortError();
		const { cmd, argv, options } = await this.command(args, opts.watchBus ?? true);
		if (this.disposed) throw abortError();
		// Outside Flatpak the process leads its own group, so kill() can reach its children.
		const detached = !this.isFlatpak() && process.platform !== 'win32';
		return spawn(cmd, argv, { ...options, detached, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
	}

	/**
	 * Stop a process started by spawn(). `qmd` is a launcher script that runs the real
	 * program as a child, so the whole process group has to be signalled:
	 * flatpak-spawn forwards SIGINT to the host process group (SIGTERM would only
	 * reach the launcher and leave the real process running).
	 */
	kill(child: ChildProcess, signal: NodeJS.Signals = 'SIGINT'): void {
		if (process.platform === 'win32' && child.pid) {
			if (this.isRunning(child)) stopWindowsTree(child.pid, signal, () => {
				if (this.isRunning(child)) child.kill('SIGKILL');
			});
			return;
		}
		if (!this.isFlatpak() && child.pid) {
			try {
				process.kill(-child.pid, signal);
				return;
			} catch {
				// process group may already be gone or child is not a group leader; fall through
			}
		}
		if (child.exitCode === null && child.signalCode === null) {
			child.kill(signal);
		}
	}

	async status(signal?: AbortSignal): Promise<QmdStatus> {
		const out = stripAnsi(await this.exec(['status'], { timeoutMs: 15000, signal }));
		const num = (re: RegExp) => Number(re.exec(out)?.[1] ?? 0);
		return {
			indexPath: /^Index:\s*(.+)$/m.exec(out)?.[1].trim() ?? '',
			docs: num(/Total:\s+(\d+)/),
			vectors: num(/Vectors:\s+(\d+)/),
			pending: num(/Pending:\s+(\d+)/),
			orphaned: num(/Orphaned:\s+(\d+)/),
			updated: /Updated:\s+(.+)$/m.exec(out)?.[1].trim() ?? '',
		};
	}

	/**
	 * Confirm qmd really resolves to this project's index. Without this check a missing
	 * or misplaced .qmd makes qmd fall back to the global index without saying so.
	 * Those two findings, an index with no collections, and a qmd that cannot be started
	 * set `problem`; any other failed or slow `qmd status` (say, during an embed) is
	 * reported in `checkError` and does not block searching.
	 */
	async verify(signal?: AbortSignal): Promise<QmdStatus | null> {
		if (signal?.aborted || this.disposed) return null;
		const project = this.projectDir;
		const binary = this.getSettings().qmdBinaryPath;
		const stale = () => signal?.aborted || this.disposed || this.projectDir !== project || this.getSettings().qmdBinaryPath !== binary;
		if (this.problem) this.resetBinary();
		this.checkError = null;
		const configPath = this.configPath();
		if (!configPath) {
			this.problem = `No .qmd/index.yml in ${this.projectDir}. Run "qmd init" and "qmd collection add ." there, or fix the index location.`;
			return null;
		}
		let status: QmdStatus;
		try {
			status = await this.status(signal);
			if (stale()) return null;
		} catch (e) {
			if (stale()) return null;
			const problem = await this.startProblem(e);
			if (stale()) return null;
			this.problem = problem;
			if (!this.problem) {
				this.problem = this.collectionsProblem(configPath);
				this.checkError = e instanceof Error ? e.message : String(e);
			}
			return null;
		}
		const matches = !!status.indexPath && samePath(status.indexPath, this.indexPath);
		this.problem = matches
			? this.collectionsProblem(configPath)
			: `qmd is using ${status.indexPath || 'an unknown index'}, expected ${this.indexPath}.`;
		return this.problem ? null : status;
	}

	/** Why qmd could not be started at all, or null when the error came from qmd itself. */
	private async startProblem(e: unknown): Promise<string | null> {
		const fix = 'Set "Path to qmd" in the settings, or start Obsidian from a terminal.';
		if (isNotFound(e)) {
			const binary = await this.resolveBinary();
			return path.isAbsolute(binary) ? `Could not find qmd at ${binary}. ${fix}` : `Could not find qmd. ${fix}`;
		}
		const message = e instanceof Error ? e.message : '';
		if (/env: .*node.*: No such file or directory/.test(message)) {
			return `Found qmd, but not the node program it needs. ${fix}`;
		}
		return null;
	}

	/** An index made by `qmd init` alone has no collections, so updating it indexes nothing. */
	private collectionsProblem(configPath: string): string | null {
		try {
			if (parseCollections(fs.readFileSync(configPath, 'utf8'), this.projectDir).length > 0) return null;
		} catch {
			return null; // a malformed file makes qmd itself fail, which is reported as such
		}
		return `The index has no collections, so there is nothing to search. Run "qmd collection add ." in ${this.projectDir}.`;
	}
}
