import type { ChildProcess } from 'child_process';
import type { QmdRunner } from './runner';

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
	runner: Pick<QmdRunner, 'kill' | 'isFlatpak'>,
	child: ChildProcess,
	graceMs: number,
	drained: () => boolean = () => true
): Promise<void> {
	const flatpak = runner.isFlatpak();
	const deadline = Date.now() + graceMs;
	while (running(child, flatpak) || !drained()) {
		const left = deadline - Date.now();
		if (left <= 0) {
			if (running(child, flatpak)) runner.kill(child, 'SIGKILL');
			return;
		}
		await new Promise<void>((resolve) => window.setTimeout(resolve, Math.min(100, left)));
	}
}
