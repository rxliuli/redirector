import { fakeBrowser } from "@webext-core/fake-browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { reviewPrompt } from "$lib/review";
import ReviewPrompt from "./ReviewPrompt";

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

describe("ReviewPrompt", () => {
	beforeEach(() => {
		Reflect.set(globalThis, "browser", fakeBrowser);
		fakeBrowser.reset();
		reviewPrompt.resetSessionCache();
	});

	afterEach(() => {
		Reflect.deleteProperty(globalThis, "browser");
		vi.restoreAllMocks();
	});

	it("does not render when the user has not reached the milestone", async () => {
		const screen = await render(<ReviewPrompt />);
		await expect
			.element(screen.getByRole("region", { name: "Review Redirector" }))
			.not.toBeInTheDocument();
	});

	it("renders when eligible (including legacy redirectCount data) and persists reviewed state", async () => {
		await browser.storage.local.set({
			"review-usage": {
				installedAt: Date.now() - SEVEN_DAYS_MS - 1000,
				redirectCount: 15,
			},
		});

		const screen = await render(<ReviewPrompt />);
		const region = screen.getByRole("region", { name: "Review Redirector" });
		await expect.element(region).toBeVisible();

		const rateLink = screen.getByRole("link", { name: "Leave a Review" });
		await expect.element(rateLink).toBeVisible();
		await expect
			.element(screen.getByRole("link", { name: "Send Feedback" }))
			.toBeVisible();

		// Prevent navigation from opening a tab during click
		rateLink.element().addEventListener("click", (e) => e.preventDefault());
		await rateLink.click();

		await expect.element(region).not.toBeInTheDocument();
		const stored = await browser.storage.sync.get("extport-review-state");
		expect(stored["extport-review-state"]).toEqual({ status: "reviewed" });
	});

	it("snoozes on Later click and persists snoozeCount", async () => {
		await browser.storage.local.set({
			"extport-review-usage": {
				installedAt: Date.now() - SEVEN_DAYS_MS - 1000,
				actions: 15,
				activeDays: [],
			},
		});

		const screen = await render(<ReviewPrompt />);
		await screen.getByRole("button", { name: "Later" }).click();

		await expect
			.element(screen.getByRole("region", { name: "Review Redirector" }))
			.not.toBeInTheDocument();

		const stored = await browser.storage.sync.get("extport-review-state");
		expect(stored["extport-review-state"]).toMatchObject({
			status: "snoozed",
			snoozeCount: 1,
		});
	});

	it("permanently dismisses when clicking the close button", async () => {
		await browser.storage.local.set({
			"extport-review-usage": {
				installedAt: Date.now() - SEVEN_DAYS_MS - 1000,
				actions: 15,
				activeDays: [],
			},
		});

		const screen = await render(<ReviewPrompt />);
		await screen.getByRole("button", { name: "Dismiss review prompt" }).click();

		await expect
			.element(screen.getByRole("region", { name: "Review Redirector" }))
			.not.toBeInTheDocument();

		const stored = await browser.storage.sync.get("extport-review-state");
		expect(stored["extport-review-state"]).toEqual({ status: "dismissed" });
	});
});
