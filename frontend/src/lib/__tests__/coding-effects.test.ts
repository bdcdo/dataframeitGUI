import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deferred: [] as Array<() => unknown>,
  resync: vi.fn(async () => ({ checked: 0, changes: [] })),
}));
vi.mock("next/server", () => ({ after: (callback: () => unknown) => void mocks.deferred.push(callback) }));
vi.mock("@/lib/supabase/admin", () => ({ createSupabaseAdmin: () => "admin" }));
vi.mock("@/lib/server/compare-assignment-sync", () => ({
  resyncProjectCompareAssignments: mocks.resync,
}));

import { scheduleComparisonSync } from "@/lib/server/coding-effects";

const run = async (answeredReopened: boolean) => {
  scheduleComparisonSync("p1", "d1", { answeredReopened });
  await Promise.all(mocks.deferred.splice(0).map((callback) => callback()));
};

beforeEach(() => vi.clearAllMocks());

it("envio comum não mexe na comparação que concluiu com voto", async () => {
  await run(false);
  expect(mocks.resync.mock.calls).toEqual([["admin", "p1", { documentIds: ["d1"], keepVoted: true }]]);
});

it("resposta à pergunta reaberta também reabre a votada, e a falha só vai ao log", async () => {
  await run(true);
  expect(mocks.resync.mock.calls).toEqual([["admin", "p1", { documentIds: ["d1"], keepVoted: false }]]);

  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.resync.mockRejectedValueOnce(new Error("caiu"));
  await expect(run(true)).resolves.toBeUndefined();
  expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("caiu"));
  consoleError.mockRestore();
});
