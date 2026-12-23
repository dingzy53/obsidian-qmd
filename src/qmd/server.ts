import { ChildProcess, execFile } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import { QmdSettings } from '../types';
import { realPath } from './config';
import { QmdRunner, stripAnsi } from './runner';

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

const PORT_ATTEMPTS = 6;
const LOG_LINES = 50;
const MAX_AUTO_RESTARTS = 3;

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

function alive(child: ChildProcess): boolean {
	return child.exitCode === null && child.signalCode === null;
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function signalPidGroup(pid: number, signal: NodeJS.Signals): boolean {
	if (process.platform !== 'win32') {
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
	const normalized = cmdline.toLowerCase();
	if (!normalized.includes('qmd') || !/\bmcp\b/.test(normalized) || !normalized.includes('--http')) return false;
	const match = /--port(?:=|\s+)(\d+)/.exec(normalized);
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
		private storage?: ServerStorage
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

	/** Give a process that got SIGINT time to exit, then make sure its whole group is gone. */
	private async reap(child: ChildProcess): Promise<void> {
		const exited = new Promise<void>((resolve) => {
			if (!alive(child)) resolve();
			else child.once('exit', () => resolve());
		});
		await Promise.race([exited, sleep(3000)]);
		this.runner.kill(child, 'SIGKILL');
		this.forget(child);
	}

	/** Clear the record of this process, but not one written by a newer plugin instance or left by an orphan. */
	private forget(child: ChildProcess): void {
		if (this.storage?.load()?.pid === child.pid) this.storage?.save(null);
	}

	private async doStop(child: ChildProcess | null): Promise<void> {
		if (child) await this.reap(child);
		// The server closes its database after the launcher has gone; wait until the port
		// is really free, so a restart never overlaps with (or mistakes) the old process.
		for (let i = 0; i < 40 && this.port && (await this.healthy(this.port)); i++) await sleep(125);
		this.setState('stopped');
	}

	private async doStart(generation: number): Promise<void> {
		if (!this.wanted || generation !== this.generation || !this.usable() || this.state === 'ready') return;
		this.clearRestart();
		await this.launch(generation);
	}

	private async reapOrphanedServer(): Promise<void> {
		const record = this.storage?.load();
		if (!record || !Number.isInteger(record.pid) || record.pid <= 0) return;
		if (realPath(record.projectDir) !== realPath(this.runner.projectDir)) return;
		if (!pidAlive(record.pid)) {
			this.storage?.save(null);
			return;
		}
		const cmd = await readPidCommand(record.pid);
		if (!isManagedQmdServerCommand(cmd, record.port)) {
			this.storage?.save(null);
			return;
		}
		this.note(`reaping orphaned qmd server (pid ${record.pid}, port ${record.port})`);
		signalPidGroup(record.pid, 'SIGINT');
		for (let i = 0; i < 12 && pidAlive(record.pid); i++) await sleep(125);
		if (pidAlive(record.pid)) signalPidGroup(record.pid, 'SIGKILL');
		for (let i = 0; i < 16 && (await this.healthy(record.port)); i++) await sleep(125);
		this.storage?.save(null);
	}

	private async launch(generation: number): Promise<void> {
		this.setState('starting');
		await this.reapOrphanedServer();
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
		this.child = child;
		if (child.pid && !this.runner.isFlatpak()) {
			this.storage?.save({ pid: child.pid, port, projectDir: realPath(this.runner.projectDir) });
		}
		let portBusy = false;
		// The server logs every request; the pipes must be read or they fill up and block it.
		const drain = (data: Buffer) => {
			for (const line of stripAnsi(data.toString('utf8')).split('\n')) {
				if (!line.trim()) continue;
				if (line.includes('already in use')) portBusy = true;
				this.note(line.trim());
			}
		};
		child.stdout?.on('data', drain);
		child.stderr?.on('data', drain);
		child.on('error', (e) => this.note(`spawn error: ${e.message}`));
		child.on('exit', (code, signal) => this.onExit(child, code, signal));

		const deadline = Date.now() + 30000;
		while (Date.now() < deadline && alive(child) && generation === this.generation) {
			if (await this.healthy(port)) {
				// Someone else answered on this port, or the launch was interrupted meanwhile.
				if (!alive(child) || generation !== this.generation) break;
				this.port = port;
				this.readySince = Date.now();
				this.setState('ready');
				void this.warmUp();
				return 'ready';
			}
			await sleep(250);
		}
		// Not signalled yet: the launch failed, or it was interrupted while the spawn above was
		// pending, when interrupt() could not see this child.
		if (this.child === child) {
			this.child = null;
			this.runner.kill(child, 'SIGINT');
		}
		await this.reap(child);
		return portBusy ? 'busy' : 'failed';
	}

	private onExit(child: ChildProcess, code: number | null, signal: string | null): void {
		if (this.child !== child) return;
		this.child = null;
		// The launcher can die alone and leave the real server running with nobody to stop it.
		this.runner.kill(child, 'SIGKILL');
		this.forget(child);
		if (this.state !== 'ready') return;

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
		await this.request('POST', '/query', body, undefined, 120000).catch(() => undefined);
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
			const payload = body === undefined ? undefined : JSON.stringify(body);
			const headers: Record<string, string | number> = payload
				? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
				: {};
			const req = http.request({ host: 'localhost', port, path, method, headers, signal, timeout: timeoutMs }, (res) => {
				const chunks: Buffer[] = [];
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
			req.on('timeout', () => req.destroy(new Error('qmd server timed out')));
			req.on('error', reject);
			req.end(payload);
		});
	}
}
