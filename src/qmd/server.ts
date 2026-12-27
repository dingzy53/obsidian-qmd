import { ChildProcess, execFile } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import { QmdSettings } from '../types';
import { realPath } from './config';
import { QmdRunner, stripAnsi } from './runner';
import { pidAlive, stopWindowsTree, waitForExit, windowsPidCommand } from './process';

export type ServerState = 'stopped' | 'starting' | 'ready' | 'failed';

export interface ManagedServerRecord {
	pid: number;
	port: number;
	projectDir: string;
}

export interface ServerStorage {
	load(): ManagedServerRecord | null;
	save(record: ManagedServerRecord | null): void;
}

const SERVER_GRACE_MS = 5500;
const PORT_ATTEMPTS = 6;
const LOG_LINES = 50;
const MAX_AUTO_RESTARTS = 3;

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

function alive(child: ChildProcess): boolean {
	return child.exitCode === null && child.signalCode === null;
}

function signalPidGroup(pid: number, signal: NodeJS.Signals): boolean {
	if (process.platform === 'win32') {
		stopWindowsTree(pid, signal);
		return true;
	}
	if (pid > 0) {
		try {
			process.kill(-pid, signal);
			return true;
		} catch {
			// not a group leader; fall through to direct pid
		}
	}
	try {
		process.kill(pid, signal);
		return true;
	} catch {
		return false;
	}
}

async function readPidCommand(pid: number): Promise<string> {
	if (process.platform === 'win32') return windowsPidCommand(pid);
	if (process.platform === 'linux') {
		try {
			return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+/g, ' ').trim();
		} catch {
			return '';
		}
	}
	if (process.platform === 'darwin') {
		return new Promise<string>((resolve) => {
			execFile('ps', ['-p', String(pid), '-o', 'command='], { timeout: 1000 }, (err, stdout) => {
				resolve(err ? '' : stdout.trim());
			});
		});
	}
	return '';
}

/** True when a command line belongs to a `qmd mcp --http --port <port>` process we spawned. */
export function isManagedQmdServerCommand(cmdline: string, port: number): boolean {
	if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
	const command = cmdline.trim().replace(/["']/g, '');
	const match = /(?:^|[\\/\s])qmd(?:\.js|\.exe)?\s+mcp\s+--http\s+--port(?:=|\s+)(\d+)$/i.exec(command);
	return match?.[1] === String(port);
}

/**
 * Owns one `qmd mcp --http` process for the project index, so the models stay loaded
 * between searches. Only ever talks to a server it started itself.
 */
export class QmdServer {
	state: ServerState = 'stopped';
	port = 0;
	readonly log: string[] = [];

	private child: ChildProcess | null = null;
	private closed = new WeakSet<ChildProcess>();
	private warmAbort: AbortController | null = null;
	/** Whether the server should be on: what the last start(), restart() or stop() asked for. */
	private wanted = false;
	/** Raised by whatever overtakes a start; an older start then does nothing more. */
	private generation = 0;
	private disposed = false;
	/** Server operations run one at a time. They must not await the public methods, which queue here. */
	private queue: Promise<void> = Promise.resolve();
	private autoRestarts = 0;
	private readySince = 0;
	private restartTimer: number | null = null;
	private listeners = new Set<() => void>();

	constructor(
		private runner: QmdRunner,
		private getSettings: () => QmdSettings,
		private storage?: ServerStorage,
		private mayWarmUp: () => boolean = () => true
	) {}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private setState(state: ServerState): void {
		if (this.state === state) return;
		this.state = state;
		this.listeners.forEach((fn) => fn());
	}

	private note(line: string): void {
		this.log.push(line);
		if (this.log.length > LOG_LINES) this.log.splice(0, this.log.length - LOG_LINES);
	}

	private enqueue(op: () => Promise<void>): Promise<void> {
		const next = this.queue.then(op);
		this.queue = next.catch(() => undefined);
		return next;
	}

	private usable(): boolean {
		return !this.disposed && this.getSettings().serverEnabled && !this.runner.problem;
	}

	async start(): Promise<void> {
		if (!this.usable()) return;
		this.wanted = true;
		const generation = this.generation;
		return this.enqueue(() => this.doStart(generation));
	}

	async stop(): Promise<void> {
		this.wanted = false;
		const child = this.interrupt();
		return this.enqueue(() => this.doStop(child));
	}

	async restart(): Promise<void> {
		this.wanted = this.usable();
		this.autoRestarts = 0;
		return this.whileStopped(() => Promise.resolve());
	}

	/** Run a job with the server off, then start it again unless it was off or has been stopped meanwhile. */
	async whileStopped(job: () => Promise<void>): Promise<void> {
		const child = this.interrupt();
		const generation = this.generation;
		return this.enqueue(async () => {
			await this.doStop(child);
			try {
				await job();
			} finally {
				await this.doStart(generation);
			}
		});
	}

	/** Stop for good (plugin unload, Obsidian quit). The signal is sent before this returns. */
	dispose(): Promise<void> {
		this.disposed = true;
		return this.stop();
	}

	/**
	 * End the current server, launch or pending restart at once, without waiting for the queue.
	 * Returns the signalled process: the queued doStop() has to see it through.
	 */
	private interrupt(): ChildProcess | null {
		this.generation++;
		this.warmAbort?.abort();
		this.warmAbort = null;
		this.clearRestart();
		const child = this.child;
		this.child = null;
		if (child) this.runner.kill(child, 'SIGINT');
		return child;
	}

	private clearRestart(): void {
		if (this.restartTimer !== null) window.clearTimeout(this.restartTimer);
		this.restartTimer = null;
	}

	/** Wait for the actual server and its pipes, even after the launcher exits. */
	private async reap(child: ChildProcess): Promise<void> {
		await waitForExit(this.runner, child, SERVER_GRACE_MS, () => this.closed.has(child));
		this.forget(child);
	}

	/** Clear the record of this process, but not one written by a newer plugin instance or left by an orphan. */
	private forget(child: ChildProcess): void {
		if (child.pid && !this.runner.isRunning(child) && this.storage?.load()?.pid === child.pid) this.storage.save(null);
	}

	private async doStop(child: ChildProcess | null): Promise<void> {
		if (child) await this.reap(child);
		this.port = 0;
		this.setState('stopped');
	}

	private async doStart(generation: number): Promise<void> {
		if (!this.wanted || generation !== this.generation || !this.usable() || this.state === 'ready') return;
		this.clearRestart();
		await this.launch(generation);
	}

	private async reapOrphanedServer(generation: number): Promise<void> {
		const record = this.storage?.load();
		if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0) return;
		if (realPath(record.projectDir) !== realPath(this.runner.projectDir)) return;
		const current = () => {
			const saved = this.storage?.load();
			return saved?.pid === record.pid && saved.port === record.port && saved.projectDir === record.projectDir;
		};
		if (!pidAlive(record.pid)) {
			if (current()) this.storage?.save(null);
			return;
		}
		const cmd = await readPidCommand(record.pid);
		if (generation !== this.generation || !current()) return;
		if (!isManagedQmdServerCommand(cmd, record.port)) {
			this.storage?.save(null);
			return;
		}
		this.note(`reaping orphaned qmd server (pid ${record.pid}, port ${record.port})`);
		signalPidGroup(record.pid, 'SIGINT');
		const remains = () => pidAlive(record.pid) || (process.platform !== 'win32' && pidAlive(-record.pid));
		const deadline = Date.now() + SERVER_GRACE_MS;
		while (remains() && Date.now() < deadline) await sleep(125);
		if (remains() && current()) {
			// A PID may have been reused during the grace period. Check again before escalation.
			if (pidAlive(record.pid)) {
				const latest = await readPidCommand(record.pid);
				if (current() && latest === cmd) signalPidGroup(record.pid, 'SIGKILL');
			} else if (process.platform !== 'win32') {
				// This was a verified process group. Never fall back to an unverified single PID.
				try { process.kill(-record.pid, 'SIGKILL'); } catch { /* already gone */ }
			}
			for (let i = 0; i < 16 && remains(); i++) await sleep(125);
		}
		if (current() && !remains()) this.storage?.save(null);
	}

	private async launch(generation: number): Promise<void> {
		this.setState('starting');
		await this.reapOrphanedServer(generation);
		if (generation !== this.generation) return;
		const base = this.getSettings().serverPort;
		for (let port = base; port < base + PORT_ATTEMPTS; port++) {
			// Never adopt a server we did not start: it may be serving a different index.
			const taken = await this.healthy(port);
			if (generation !== this.generation) return;
			if (taken) {
				this.note(`port ${port} is taken by another server, trying ${port + 1}`);
				continue;
			}
			const outcome = await this.spawnOn(port, generation);
			if (generation !== this.generation || outcome === 'ready') return;
			if (outcome === 'failed') break;
		}
		// Starts queued during this launch share its outcome instead of trying again.
		this.generation++;
		this.setState('failed');
	}

	private async spawnOn(port: number, generation: number): Promise<'ready' | 'busy' | 'failed'> {
		let child: ChildProcess;
		try {
			child = await this.runner.spawn(['mcp', '--http', '--port', String(port)], { watchBus: true });
		} catch (e) {
			this.note(e instanceof Error ? e.message : String(e));
			return 'failed';
		}
		let portBusy = false;
		// The server logs every request; the pipes must be read or they fill up and block it.
		const drain = (data: Buffer) => {
			for (const line of stripAnsi(data.toString('utf8')).split('\n')) {
				if (!line.trim()) continue;
				if (/already in use|EADDRINUSE/i.test(line)) portBusy = true;
				this.note(line.trim());
			}
		};
		child.stdout?.on('data', drain);
		child.stderr?.on('data', drain);
		child.on('error', (e) => this.note(`spawn error: ${e.message}`));
		child.once('close', () => this.closed.add(child));
		child.once('exit', (code, signal) => this.onExit(child, code, signal));
		if (this.disposed || generation !== this.generation) {
			// A newer instance may already own the PID record.
			this.runner.kill(child, 'SIGINT');
			await this.reap(child);
			return 'failed';
		}
		this.child = child;
		if (child.pid && !this.runner.isFlatpak()) {
			this.storage?.save({ pid: child.pid, port, projectDir: realPath(this.runner.projectDir) });
		}

		const deadline = Date.now() + 30000;
		while (Date.now() < deadline && alive(child) && generation === this.generation) {
			if (await this.healthy(port)) {
				// Someone else answered on this port, or the launch was interrupted meanwhile.
				if (!alive(child) || generation !== this.generation) break;
				this.port = port;
				this.readySince = Date.now();
				this.setState('ready');
				if (this.mayWarmUp()) void this.warmUp();
				return 'ready';
			}
			await sleep(250);
		}
		// A concurrent stop owns the interrupted launch and waits for it in doStop().
		if (this.child === child) {
			this.child = null;
			this.runner.kill(child, 'SIGINT');
			await this.reap(child);
		}
		return portBusy ? 'busy' : 'failed';
	}

	private onExit(child: ChildProcess, code: number | null, signal: string | null): void {
		// During startup, spawnOn owns cleanup and needs the final stderr chunk.
		if (this.child !== child || this.state !== 'ready') return;
		this.child = null;
		this.port = 0;
		this.warmAbort?.abort();
		// A launcher can die alone. Serialize the remaining cleanup before any restart.
		this.runner.kill(child, 'SIGINT');
		void this.enqueue(() => this.reap(child));

		this.note(`server exited (${signal ?? code})`);
		if (Date.now() - this.readySince > 5 * 60 * 1000) this.autoRestarts = 0;
		if (this.autoRestarts >= MAX_AUTO_RESTARTS) {
			this.setState('failed');
			return;
		}
		this.setState('starting');
		const delay = 1000 * 2 ** this.autoRestarts++;
		this.restartTimer = window.setTimeout(() => {
			this.restartTimer = null;
			void this.start();
		}, delay);
	}

	private async healthy(port: number): Promise<boolean> {
		try {
			const res = await this.request<{ status?: string }>('GET', '/health', undefined, undefined, 800, port);
			return res.status === 'ok';
		} catch {
			return false;
		}
	}

	/** The embedding model loads on the first vector query (~3 s); pay that before the user searches. */
	private async warmUp(): Promise<void> {
		const body = { searches: [{ type: 'vec', query: 'warm up' }], limit: 1, rerank: false };
		const controller = this.warmAbort = new AbortController();
		try {
			await this.request('POST', '/query', body, controller.signal, 120000).catch(() => undefined);
		} finally {
			if (this.warmAbort === controller) this.warmAbort = null;
		}
	}

	/**
	 * JSON request over Node's http module. Renderer fetch() would add an
	 * `Origin: app://obsidian.md` header, which the server rejects with 403.
	 */
	request<T>(
		method: 'GET' | 'POST',
		path: string,
		body?: unknown,
		signal?: AbortSignal,
		timeoutMs = 30000,
		port = this.port
	): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			if (!Number.isInteger(port) || port < 1 || port > 65535) {
				return reject(new Error('The qmd server is not running.'));
			}
			const payload = body === undefined ? undefined : JSON.stringify(body);
			const headers: Record<string, string | number> = payload
				? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
				: {};
			const req = http.request({ host: 'localhost', port, path, method, headers, signal, timeout: timeoutMs }, (res) => {
				const chunks: Buffer[] = [];
				const incomplete = () => reject(new Error('The qmd server closed the connection before finishing the response.'));
				res.once('error', reject);
				res.once('aborted', incomplete);
				res.once('close', () => {
					if (!res.complete) incomplete();
				});
				res.on('data', (chunk: Buffer) => chunks.push(chunk));
				res.on('end', () => {
					const text = Buffer.concat(chunks).toString('utf8');
					if (res.statusCode !== 200) {
						return reject(new Error(`qmd server ${res.statusCode}: ${text.slice(0, 200)}`));
					}
					try {
						resolve(JSON.parse(text) as T);
					} catch (e) {
						reject(e instanceof Error ? e : new Error(String(e)));
					}
				});
			});
			// Socket timeouts cover inactivity. A slow stream also needs an absolute deadline.
			const expire = () => req.destroy(new Error('The qmd server timed out. Check indexing progress and retry.'));
			const deadline = window.setTimeout(expire, timeoutMs);
			req.once('close', () => window.clearTimeout(deadline));
			req.once('timeout', expire);
			req.on('error', reject);
			req.end(payload);
		});
	}
}
