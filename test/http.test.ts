import { EventEmitter } from "events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { QmdRunner } from "../src/qmd/runner";
import { QmdServer } from "../src/qmd/server";
import { DEFAULT_SETTINGS } from "../src/types";

const mock = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("http", () => mock);

const server = new QmdServer({} as QmdRunner, () => DEFAULT_SETTINGS);
let response: EventEmitter;
let request: EventEmitter;

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("window", { setTimeout, clearTimeout });
	response = Object.assign(new EventEmitter(), { complete: false, statusCode: 200 });
	request = Object.assign(new EventEmitter(), {
		end: vi.fn(),
		destroy: (error: Error) => {
			request.emit("error", error);
			request.emit("close");
		},
	});
	mock.request.mockImplementation((_options, ready: (res: EventEmitter) => void) => {
		ready(response);
		return request;
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
	mock.request.mockReset();
});

it.each(["error", "aborted", "close"])("rejects premature response %s without waiting for a timeout", async (event) => {
	const result = server.request("GET", "/health", undefined, undefined, 500, 47100);
	response.emit("data", Buffer.from("{"));
	response.emit(event, new Error("broken pipe"));
	request.emit("close");
	await expect(result).rejects.toThrow(/broken pipe|closed the connection/);
	expect(vi.getTimerCount()).toBe(0);
});

it("bounds a trickling response even when the socket never idles", async () => {
	const result = expect(server.request("GET", "/health", undefined, undefined, 500, 47100)).rejects.toThrow("timed out");
	response.emit("data", Buffer.from("{"));
	await vi.advanceTimersByTimeAsync(500);
	await result;
	expect(vi.getTimerCount()).toBe(0);
});

it("never opens a request to the default HTTP port when the server is stopped", async () => {
	await expect(server.request("POST", "/query")).rejects.toThrow("not running");
	expect(mock.request).not.toHaveBeenCalled();
});
