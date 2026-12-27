import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deferred: [] as Array<() => unknown>,
  refresh: vi.fn(async () => {}),
}));
vi.mock("next/server", () => ({ after: (callback: () => unknown) => void mocks.deferred.push(callback) }));
vi.mock("@/lib/supabase/admin", () => ({ createSupabaseAdmin: () => "admin" }));
vi.mock("@/lib/server/compare-assignment-sync", () => ({ refreshComparisons: mocks.refresh }));

import { scheduleComparisonSync } from "@/lib/server/coding-effects";

it.each([
  ["envio comum não mexe na comparação votada", false, true],
  ["resposta à pergunta reaberta também reabre a votada", true, false],
])("%s, e só roda depois da resposta", async (_name, answeredReopened, keepVoted) => {
  mocks.refresh.mockClear();
  scheduleComparisonSync("p1", "d1", { answeredReopened });
  expect(mocks.refresh).not.toHaveBeenCalled();
  await Promise.all(mocks.deferred.splice(0).map((callback) => callback()));
  expect(mocks.refresh.mock.calls).toEqual([["admin", "p1", ["d1"], { keepVoted }]]);
});
