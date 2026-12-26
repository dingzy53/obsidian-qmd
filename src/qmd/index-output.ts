import { StringDecoder } from 'string_decoder';
import { stripAnsi } from './runner';

export interface IndexReport {
	added: number;
	updated: number;
	removed: number;
	needsVectors: boolean;
	embedded: number;
}

/** Each pipe has its own UTF-8 decoder. Consume summaries before discarding progress noise. */
export class IndexOutput {
	hasSummary = false;
	readonly report: IndexReport = { added: 0, updated: 0, removed: 0, needsVectors: false, embedded: 0 };
	private tail: string[] = [];
	private decoder = new StringDecoder('utf8');
	private partial = '';

	write(data: Buffer): void {
		const lines = (this.partial + this.decoder.write(data)).split(/[\r\n]+/);
		this.partial = (lines.pop() ?? '').slice(-8192);
		for (const line of lines) this.line(line);
	}

	end(): string {
		this.line(this.partial + this.decoder.end());
		return this.tail.join(' ');
	}

	private line(value: string): void {
		const text = stripAnsi(value).trim();
		if (!text) return;
		this.tail.push(text.slice(-1000));
		if (this.tail.length > 3) this.tail.shift();
		for (const m of text.matchAll(/Indexed:\s*(\d+) new,\s*(\d+) updated,\s*\d+ unchanged,\s*(\d+) removed/g)) {
			this.hasSummary = true;
			this.report.added += Number(m[1]);
			this.report.updated += Number(m[2]);
			this.report.removed += Number(m[3]);
		}
		if (/\b[1-9]\d* unique hashes need vectors\b/.test(text)) this.report.needsVectors = true;
		const embedded = /Embedded\s+([\d,]+)\s+chunks?\b/i.exec(text);
		if (embedded) this.report.embedded += Number(embedded[1].replace(/,/g, '')) || 0;
	}
}
