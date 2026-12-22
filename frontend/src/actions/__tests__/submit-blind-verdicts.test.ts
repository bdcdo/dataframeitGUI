import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveBlindVerdict } from "@/lib/arbitration-order";
import { projectIdentityAuthModuleMock } from "@/test-utils/auth-mock";
import { copyWithRef } from "@/test-utils/error-ref";
import { makeFilterAwareSupabaseMock, type QueryError } from "@/test-utils/supabase-mock";
// Depois dos utilitários de que as fábricas de vi.mock dependem.
import { submitBlindVerdicts } from "@/actions/field-reviews";

let tableData: Record<string, unknown[]>;
let queryErrors: Record<string, QueryError | null>;

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/auth", () => projectIdentityAuthModuleMock(async () => "arbitra"));
vi.mock("@/lib/supabase/admin", () => ({ createSupabaseAdmin: () => ({}) }));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServer: async () => makeFilterAwareSupabaseMock({ tableData, queryErrors, writeCalls: [] }),
}));

const submit = () => submitBlindVerdicts("p1", "d1", [{ fieldReviewId: "fr1", choice: "a" }]);

beforeEach(() => {
  queryErrors = {};
  tableData = {
    field_reviews: [{
      id: "fr1", project_id: "p1", document_id: "d1", arbitrator_id: "arbitra", superseded_at: null,
      blind_verdict: resolveBlindVerdict("fr1", "a"),
    }],
  };
});

describe("submitBlindVerdicts: reenvio do veredito já gravado", () => {
  it("é aceito sem mudar nada", async () => {
    expect(await submit()).toEqual({ success: true });
  });

  it("com a releitura falhando, pede nova tentativa, e não diz que a linha sumiu", async () => {
    queryErrors["field_reviews:select"] = { message: "timeout" };
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await submit();
    expect(result.success).toBe(false);
    expect(result.error).toEqual(copyWithRef("Não foi possível registrar a arbitragem. Tente novamente."));
    consoleError.mockRestore();
  });
});
