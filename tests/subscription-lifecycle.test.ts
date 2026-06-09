/**
 * processSubscriptionLifecycle: orchestrates the two bulk sweeps. The DB layer
 * is mocked; we assert the returned counts and that pausing runs before grace
 * (so a row past the grace window can't be double-moved in one run).
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { processSubscriptionLifecycle } from "../src/services/fortnox/subscription-lifecycle";
import { graceExpiredTrials, pauseExpiredIntegrations } from "../src/db/queries";

vi.mock("../src/db/queries", () => ({
  graceExpiredTrials: vi.fn(),
  pauseExpiredIntegrations: vi.fn(),
}));

const grace = vi.mocked(graceExpiredTrials);
const pause = vi.mocked(pauseExpiredIntegrations);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("processSubscriptionLifecycle", () => {
  it("returns the counts from both sweeps", async () => {
    pause.mockResolvedValue(2);
    grace.mockResolvedValue(3);

    const result = await processSubscriptionLifecycle();

    expect(result).toEqual({ movedToGrace: 3, movedToPaused: 2 });
  });

  it("pauses before applying the grace sweep", async () => {
    const order: string[] = [];
    pause.mockImplementation(async () => {
      order.push("pause");
      return 0;
    });
    grace.mockImplementation(async () => {
      order.push("grace");
      return 0;
    });

    await processSubscriptionLifecycle();

    expect(order).toEqual(["pause", "grace"]);
  });
});
