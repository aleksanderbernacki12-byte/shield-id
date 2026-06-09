/**
 * processSubscriptionLifecycle: orchestrates the two bulk sweeps and notifies
 * each moved tenant's admin by SMS. The DB layer and SMS provider are mocked.
 * We assert: returned counts, pause-before-grace ordering, one SMS per moved
 * tenant, and that a failed SMS never aborts the sweep.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { processSubscriptionLifecycle } from "../src/services/fortnox/subscription-lifecycle";
import {
  graceExpiredTrials,
  pauseExpiredIntegrations,
  getAdminPhonesForTenants,
} from "../src/db/queries";

const sms = vi.hoisted(() => ({ sendSms: vi.fn() }));

vi.mock("../src/db/queries", () => ({
  graceExpiredTrials: vi.fn(),
  pauseExpiredIntegrations: vi.fn(),
  getAdminPhonesForTenants: vi.fn(),
}));
vi.mock("../src/services/sms", () => ({ getSmsProvider: () => sms }));

const grace = vi.mocked(graceExpiredTrials);
const pause = vi.mocked(pauseExpiredIntegrations);
const phones = vi.mocked(getAdminPhonesForTenants);

beforeEach(() => {
  vi.clearAllMocks();
  grace.mockResolvedValue([]);
  pause.mockResolvedValue([]);
  phones.mockResolvedValue([]);
  sms.sendSms.mockResolvedValue(undefined);
});

describe("processSubscriptionLifecycle", () => {
  it("returns the counts from both sweeps", async () => {
    pause.mockResolvedValue(["t-paused-1", "t-paused-2"]);
    grace.mockResolvedValue(["t-grace-1"]);
    phones.mockImplementation(async (ids) =>
      ids.map((id) => ({ id, admin_phone: `+4670${id}` })),
    );

    const result = await processSubscriptionLifecycle();

    expect(result).toEqual({ movedToGrace: 1, movedToPaused: 2 });
  });

  it("pauses before applying the grace sweep", async () => {
    const order: string[] = [];
    pause.mockImplementation(async () => {
      order.push("pause");
      return [];
    });
    grace.mockImplementation(async () => {
      order.push("grace");
      return [];
    });

    await processSubscriptionLifecycle();

    expect(order).toEqual(["pause", "grace"]);
  });

  it("sends one SMS to each moved tenant's admin", async () => {
    pause.mockResolvedValue(["t-paused"]);
    grace.mockResolvedValue(["t-grace"]);
    phones.mockImplementation(async (ids) =>
      ids.map((id) => ({
        id,
        admin_phone: id === "t-paused" ? "+46701" : "+46702",
      })),
    );

    await processSubscriptionLifecycle();

    expect(sms.sendSms).toHaveBeenCalledTimes(2);
    expect(sms.sendSms).toHaveBeenCalledWith(
      expect.objectContaining({ to: "+46701" }),
    );
    expect(sms.sendSms).toHaveBeenCalledWith(
      expect.objectContaining({ to: "+46702" }),
    );
  });

  it("does not notify when no integrations moved", async () => {
    await processSubscriptionLifecycle();

    expect(phones).not.toHaveBeenCalled();
    expect(sms.sendSms).not.toHaveBeenCalled();
  });

  it("does not let a failed SMS abort the sweep", async () => {
    pause.mockResolvedValue(["t-paused"]);
    phones.mockResolvedValue([{ id: "t-paused", admin_phone: "+46701" }]);
    sms.sendSms.mockRejectedValue(new Error("twilio down"));

    const result = await processSubscriptionLifecycle();

    expect(result).toEqual({ movedToGrace: 0, movedToPaused: 1 });
  });
});
