import type { TFile } from 'obsidian';

export interface QmdSettings {
	qmdBinaryPath: string;
	projectDir: string; // folder that contains .qmd; empty = vault root
	serverEnabled: boolean;
	serverPort: number;
	refreshOnLaunch: boolean;
	dailyRefresh: boolean;
	dailyHour: number;
	embedOnRefresh: boolean;
	maxResults: number;
	relatedResults: number;
	deepRerank: boolean;
	candidateLimit: number;
	deepTimeoutMinutes: number | null; // null = default (10 min, 20 with rerank); 0 = no limit
	hoverDelayMs: number; // wait before the sidebar page preview opens; 0 = at once
	lastIndexRun: number; // epoch ms, 0 = never
	history: string[];
}

export const DEFAULT_SETTINGS: QmdSettings = {
	qmdBinaryPath: '',
	projectDir: '',
	serverEnabled: true,
	serverPort: 8421, // not qmd's default 8181, so a hand-started server is never mistaken for ours
	refreshOnLaunch: true,
	dailyRefresh: true,
	dailyHour: 4,
	embedOnRefresh: true,
	maxResults: 20,
	relatedResults: 10,
	deepRerank: false,
	candidateLimit: 10,
	deepTimeoutMinutes: null,
	hoverDelayMs: 2000,
	lastIndexRun: 0,
	history: [],
};

export const HISTORY_SIZE = 20;

/** Reject malformed synced values before they reach process launch or indexing. */
export function readSettings(value: unknown): QmdSettings {
	const raw = value && typeof value === 'object' ? value as Partial<QmdSettings> : {};
	const out = { ...DEFAULT_SETTINGS, history: [] as string[] };
	for (const key of ['qmdBinaryPath', 'projectDir'] as const) {
		const path = raw[key];
		if (typeof path === 'string') out[key] = path.trim();
	}
	for (const key of ['serverEnabled', 'refreshOnLaunch', 'dailyRefresh', 'embedOnRefresh', 'deepRerank'] as const) {
		const flag = raw[key];
		if (typeof flag === 'boolean') out[key] = flag;
	}
	for (const [key, min, max] of [
		['serverPort', 1024, 65530], ['dailyHour', 0, 23], ['maxResults', 5, 40], ['relatedResults', 3, 30],
		['candidateLimit', 5, 40], ['deepTimeoutMinutes', 0, 1440], ['hoverDelayMs', 0, 5000],
		['lastIndexRun', 0, Number.MAX_SAFE_INTEGER],
	] as const) {
		const n = raw[key];
		if (typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max) out[key] = n;
	}
	if (Array.isArray(raw.history)) {
		out.history = raw.history.filter((entry: unknown) => typeof entry === 'string' && entry.trim()).slice(0, HISTORY_SIZE);
	}
	return out;
}

export interface QmdResult {
	file: TFile | null; // null = not in the vault (index out of date)
	path: string; // vault-relative when inside the vault, absolute otherwise
	line: number; // 1-based matched line, 0 = unknown
	title: string; // first heading of the document, as qmd extracted it
	score: number;
	snippet: string; // qmd's snippet as plain text
	snippetLine: number; // 1-based file line the snippet starts at, 0 = unknown
}

export interface SearchOutcome {
	results: QmdResult[];
	degraded: boolean; // true = keyword only, because the server was not available
}

export function isAbort(e: unknown): boolean {
	const err = e as { name?: string; code?: string } | null;
	return err?.name === 'AbortError' || err?.code === 'ABORT_ERR';
}
