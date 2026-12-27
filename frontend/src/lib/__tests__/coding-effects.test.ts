import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deferred: [] as Array<() => unknown>,
  conclude: vi.fn(async () => {}),
  resync: vi.fn(async () => ({ checked: 0, changes: [] })),
}));
vi.mock("next/server", () => ({ after: (callback: () => unknown) => void mocks.deferred.push(callback) }));
vi.mock("@/lib/supabase/admin", () => ({ createSupabaseAdmin: () => "admin" }));
vi.mock("@/lib/server/compare-assignment-sync", () => ({
  concludeSettledComparisons: mocks.conclude, resyncProjectCompareAssignments: mocks.resync,
}));

import { scheduleComparisonSync } from "@/lib/server/coding-effects";

const run = async (answeredReopened: boolean) => {
  scheduleComparisonSync("p1", "d1", { answeredReopened });
  await Promise.all(mocks.deferred.splice(0).map((callback) => callback()));
};

beforeEach(() => vi.clearAllMocks());

it("envio comum só conclui", async () => {
  await run(false);
  expect(mocks.conclude.mock.calls).toEqual([["admin", "p1", ["d1"]]]);
  expect(mocks.resync).not.toHaveBeenCalled();
});

it("resposta à pergunta reaberta também pode reabrir, e a falha só vai ao log", async () => {
  await run(true);
  expect(mocks.resync.mock.calls).toEqual([["admin", "p1", { documentIds: ["d1"] }]]);
  expect(mocks.conclude).not.toHaveBeenCalled();

  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.resync.mockRejectedValueOnce(new Error("caiu"));
  await expect(run(true)).resolves.toBeUndefined();
  expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("caiu"));
  consoleError.mockRestore();
});
