export interface HeadingPart {
	math: boolean;
	text: string;
}

/** Match unescaped inline math, leaving currency and unmatched delimiters visible. */
export function headingParts(text: string): HeadingPart[] {
	const parts: HeadingPart[] = [];
	let start = 0;
	let open = -1;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === '\\') {
			i++;
			continue;
		}
		if (text[i] !== '$') continue;
		if (open !== -1 && i > open + 1 && !/\s/.test(text[i - 1]) && !/\d/.test(text[i + 1] ?? '')) {
			if (open > start) parts.push({ math: false, text: text.slice(start, open) });
			parts.push({ math: true, text: text.slice(open + 1, i) });
			start = i + 1;
			open = -1;
		} else {
			open = i + 1 < text.length && !/[\s$]/.test(text[i + 1]) ? i : -1;
		}
	}
	if (start < text.length) parts.push({ math: false, text: text.slice(start) });
	return parts;
}
