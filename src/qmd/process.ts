import { execFile, type ChildProcess } from 'child_process';
import { win32 } from 'path';
import type { QmdRunner } from './runner';

const system32 = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');

export function taskkillArgs(pid: number, force: boolean): string[] {
	if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid qmd process ID');
	return ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])];
}

/** Only target the tree of the launcher we own. Node's child.kill stops just its root on Windows. */
export function stopWindowsTree(pid: number, signal: NodeJS.Signals, onFailure?: () => void): void {
	execFile(win32.join(system32, 'taskkill.exe'), taskkillArgs(pid, signal === 'SIGKILL'),
		{ timeout: 1500, windowsHide: true }, (err) => {
			if (err && signal === 'SIGKILL') onFailure?.();
		});
}

/** Check one recorded PID. The only parameter in this fixed local query is an integer. */
export function windowsPidCommand(pid: number): Promise<string> {
	if (!Number.isSafeInteger(pid) || pid < 1) return Promise.resolve('');
	const exe = win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
	const query = `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`;
	return new Promise((resolve) => {
		execFile(exe, ['-NoProfile', '-NonInteractive', '-Command', query],
			{ timeout: 2500, windowsHide: true }, (err, stdout) => resolve(err ? '' : stdout.trim()));
	});
}

export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Outside Flatpak, a POSIX launcher can exit before the program in its group. */
export function running(child: ChildProcess, flatpak: boolean): boolean {
	if (child.exitCode === null && child.signalCode === null) return true;
	return !flatpak && process.platform !== 'win32' && !!child.pid && pidAlive(-child.pid);
}

/**
 * Wait after SIGINT, including when the launcher exits first. The server
 * shares a five-second deadline between HTTP drain, model and store close.
 * A caller that parses diagnostic output also needs the last pipe reads.
 */
export async function waitForExit(
	runner: Pick<QmdRunner, 'kill' | 'isRunning'>,
	child: ChildProcess,
	graceMs: number,
	drained: () => boolean = () => true
): Promise<void> {
	const deadline = Date.now() + graceMs;
	while (runner.isRunning(child) || !drained()) {
		const left = deadline - Date.now();
		if (left <= 0) {
			if (runner.isRunning(child)) {
				runner.kill(child, 'SIGKILL');
				// taskkill is asynchronous. Give the OS a bounded time to reap the launcher.
				const forced = Date.now() + 2000;
				while (runner.isRunning(child) && Date.now() < forced) {
					await new Promise<void>((resolve) => window.setTimeout(resolve, 50));
				}
			}
			return;
		}
		await new Promise<void>((resolve) => window.setTimeout(resolve, Math.min(100, left)));
	}
}
