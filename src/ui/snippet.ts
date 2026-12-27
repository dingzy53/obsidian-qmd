import { App, Component, finishRenderMath, loadMathJax, MarkdownRenderer, TFile } from 'obsidian';
import { QmdResult } from '../types';

export interface Excerpt {
	markdown: string;
	startLine: number; // 0-based file lines covered by the excerpt
	endLine: number;
	matchLine: number; // 0-based matched line, corrected for edits made since indexing
	heading: string; // nearest heading at or above the match
}

const MAX_LINES = 8;
const MAX_CHARS = 500;
const MAX_LINE_CHARS = 600;
const BLOCK_REACH = 14; // how far to stretch an excerpt to keep a $$ or code block whole

type Block = { start: number; end: number; mark: string; depth: number; closed: boolean };

function unquote(line: string, limit = Infinity): { depth: number; content: string } {
	let depth = 0;
	const prefix = / {0,3}>[ \t]?/y;
	let offset = 0;
	while (depth < limit && prefix.test(line)) {
		offset = prefix.lastIndex;
		depth++;
	}
	return { depth, content: line.slice(offset) };
}

function togglesMath(text: string): boolean {
	let open = false;
	for (let i = 0; i < text.length - 1; i++) {
		if (text[i] === '\\') i++;
		else if (text[i] === '$' && text[i + 1] === '$') {
			open = !open;
			i++;
		}
	}
	return open;
}

/** Read fences before flattening quotes so literal Markdown inside them survives. */
function findBlocks(lines: string[], bodyStart: number): (Block | undefined)[] {
	const owner = new Array<Block | undefined>(lines.length);
	let open: Block | undefined;
	for (let i = bodyStart; i < lines.length; i++) {
		const { depth, content } = unquote(lines[i]);
		if (open && depth < open.depth) open = undefined;
		const trimmed = content.trim();
		if (open) {
			open.end = i;
			owner[i] = open;
			if (depth !== open.depth) continue;
			const closed = open.mark === '$$' ? togglesMath(content)
				: trimmed.length >= open.mark.length && trimmed.startsWith(open.mark) && /^(?:`+|~+)$/.test(trimmed);
			if (closed) {
				open.closed = true;
				open = undefined;
			}
			continue;
		}
		const run = /^(`{3,}|~{3,})/.exec(trimmed)?.[1];
		if (run?.startsWith('`') && trimmed.slice(run.length).includes('`')) continue;
		const mark = run ?? (togglesMath(content) ? '$$' : '');
		if (mark) open = owner[i] = { start: i, end: i, mark, depth, closed: false };
	}
	return owner;
}

/** Cut an over-long line at a space that is not inside inline math. */
function truncate(line: string): string {
	if (line.length <= MAX_LINE_CHARS) return line;
	let inMath = false;
	let cut = -1;
	for (let i = 0; i < MAX_LINE_CHARS; i++) {
		const ch = line[i];
		if (ch === '\\') i++;
		else if (ch === '$') inMath = !inMath;
		else if (ch === ' ' && !inMath) cut = i;
	}
	return (cut > 0 ? line.slice(0, cut) : line.slice(0, MAX_LINE_CHARS)) + ' …';
}

/**
 * Block quotes and callouts are flattened to plain paragraphs (a callout title becomes
 * bold text) and horizontal rules are dropped: their boxes and margins cost more room
 * than a row has.
 */
function flatten(line: string): string {
	if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return '';
	const quoted = /^\s*(?:>\s?)+(.*)$/.exec(line);
	if (!quoted) return line;
	const callout = /^\[!\w+\][+-]?\s*(.*)$/.exec(quoted[1]);
	if (!callout) return quoted[1];
	return callout[1] ? `**${callout[1]}**` : '';
}

/** Make a line cheap and calm to render: no embeds, no big headings, no plugin code blocks. */
function tidy(line: string): string {
	return line
		.replace(/!\[\[/g, '[[')
		.replace(/!\[([^\]]*)\]\(/g, '[$1](')
		.replace(/%%.*?%%/g, '')
		.replace(/\s\^[\w-]+\s*$/, '')
		.replace(/^(\s*)#{1,6}\s+(.*?)\s*#*\s*$/, '$1**$2**');
}

/**
 * How many lines the snippet has moved since the file was indexed: find the
 * first complete snippet line in the current file and compare positions.
 */
function drift(lines: string[], result: QmdResult): number {
	if (!result.snippetLine) return 0;
	const snippet = result.snippet.split('\n');
	for (let k = 0; k < snippet.length; k++) {
		const anchor = snippet[k].trim();
		if (anchor.length < 8 || anchor.endsWith('...')) continue;
		const expected = result.snippetLine - 1 + k;
		if (lines[expected]?.trim() === anchor) return 0;
		let best = -1;
		for (let i = 0; i < lines.length; i++) {
			if (lines[i].trim() === anchor && (best < 0 || Math.abs(i - expected) < Math.abs(best - expected))) best = i;
		}
		return best < 0 ? 0 : best - expected;
	}
	return 0;
}

/**
 * Build the excerpt from the note itself rather than from qmd's 300-character cut,
 * so it always breaks on line boundaries and never splits a formula or code block.
 */
export async function buildExcerpt(app: App, result: QmdResult): Promise<Excerpt | null> {
	const file = result.file;
	if (!file) return null;
	const raw = (await app.vault.cachedRead(file)).split(/\r?\n/);
	const cache = app.metadataCache.getFileCache(file);
	const last = raw.length - 1;
	const bodyStart = cache?.frontmatterPosition ? cache.frontmatterPosition.end.line + 1 : 0;

	let match = Math.min(last, Math.max(bodyStart, result.line - 1 + drift(raw, result)));
	const owner = findBlocks(raw, bodyStart);
	const lineAt = (i: number) => {
		const block = owner[i];
		if (!block) return flatten(raw[i]);
		if (i === block.start && block.mark !== '$$') return block.mark; // remove plugin and language info
		const text = unquote(raw[i], block.depth).content;
		return i === block.end && !block.closed ? `${text}\n${block.mark}` : text;
	};
	while (match < last && !lineAt(match).trim()) match++;

	let heading = '';
	let headingLine = -1;
	for (const h of cache?.headings ?? []) {
		if (h.position.start.line > match) break;
		heading = h.heading;
		headingLine = h.position.start.line;
	}

	let start = match;
	// The heading is shown on its own row, so the excerpt starts below it.
	if (start === headingLine && start < last) {
		start++;
		while (start < last && !lineAt(start).trim()) start++;
	}
	const first = owner[start];
	let opener = '';
	if (first && first.start < start) {
		if (start - first.start <= BLOCK_REACH) start = first.start;
		else opener = first.mark;
	}

	let end = start;
	let chars = 0;
	let count = 0;
	for (let i = start; i <= last; i++) {
		if (i > Math.max(start, match) && (count >= MAX_LINES || chars >= MAX_CHARS)) break;
		end = i;
		const line = lineAt(i);
		chars += line.length;
		if (line.trim() || owner[i]) count++;
	}
	let closer = '';
	const tail = owner[end];
	if (tail && tail.end > end) {
		if (tail.end - end <= BLOCK_REACH) end = tail.end;
		else closer = tail.mark;
	}

	const body: string[] = [];
	if (opener) body.push(opener);
	for (let i = start; i <= end; i++) {
		const text = lineAt(i);
		if (owner[i]) body.push(text);
		else if (text.trim() || body[body.length - 1]?.trim()) body.push(tidy(truncate(text)));
	}
	if (closer) body.push(closer);
	const markdown = body.join('\n');
	return { markdown: markdown.trim(), startLine: start, endLine: end, matchLine: match, heading };
}

const cacheKey = (file: TFile, excerpt: Excerpt) =>
	`${file.path}:${excerpt.startLine}:${excerpt.endLine}:${file.stat.mtime}`;

/** Per-plugin cache. Retain inert copies, never render children or pop-out documents. */
export class ExcerptCache {
	private rendered = new Map<string, HTMLElement>();
	private snapshot: Document | null = null;
	private mathReady: Promise<void> | null = null;
	private active = new Set<Component>();
	private disposed = false;

	dispose(): void {
		this.disposed = true;
		this.rendered.clear();
		this.snapshot = null;
		this.mathReady = null;
		for (const component of this.active) component.unload();
		this.active.clear();
	}

	get(file: TFile, excerpt: Excerpt, doc: Document): HTMLElement | null {
		const key = cacheKey(file, excerpt);
		const node = this.rendered.get(key);
		if (!node) return null;
		this.rendered.delete(key);
		this.rendered.set(key, node);
		return doc.importNode(node, true);
	}

	async render(app: App, file: TFile, excerpt: Excerpt, doc: Document): Promise<HTMLElement | null> {
		if (this.disposed) return null;
		const key = cacheKey(file, excerpt);
		const cached = this.get(file, excerpt, doc);
		if (cached) return cached;
		if (excerpt.markdown.includes('$')) {
			await (this.mathReady ??= loadMathJax().catch((error: unknown) => {
				this.mathReady = null;
				throw error;
			}));
		}
		if (this.disposed) return null;
		const component = new Component();
		this.active.add(component);
		try {
			component.load();
			const node = doc.createElement('div');
			await MarkdownRenderer.render(app, excerpt.markdown, node, file.path, component);
			if (this.disposed) return null;
			await finishRenderMath();
			if (this.disposed || key !== cacheKey(file, excerpt)) return null;
			this.snapshot ??= doc.implementation.createHTMLDocument('');
			const oldest = this.rendered.keys().next();
			if (this.rendered.size >= 300 && !oldest.done) this.rendered.delete(oldest.value);
			this.rendered.set(key, this.snapshot.importNode(node, true));
			return doc.importNode(node, true);
		} finally {
			if (this.active.delete(component)) component.unload();
		}
	}
}
