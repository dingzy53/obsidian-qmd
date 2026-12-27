// Runtime stand-in for the `obsidian` module, so pure helpers can be unit-tested.
export class TFile {}
export class MarkdownView {}
export class Plugin {}
export class Notice {}
// Base classes of the UI, so main.ts can be imported.
export class AbstractInputSuggest {}
export class FuzzySuggestModal {}
export class ItemView {}
export class Modal {}
export class PluginSettingTab {}
export class FileSystemAdapter {}
export const Platform = { isMacOS: false };
export function debounce(fn: () => void, ms: number) {
	let timer: number | undefined;
	const run = () => {
		window.clearTimeout(timer);
		timer = window.setTimeout(fn, ms);
	};
	return Object.assign(run, { cancel: () => window.clearTimeout(timer) });
}
export { parse as parseYaml } from "yaml";
export function requestUrl(): Promise<{ status: number; headers: Record<string, string> }> {
	return Promise.reject(new Error("requestUrl is not mocked in this test"));
}
