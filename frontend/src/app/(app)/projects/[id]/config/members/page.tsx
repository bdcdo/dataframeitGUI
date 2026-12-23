import { createSupabaseServer } from "@/lib/supabase/server";
import { createSupabaseAdmin } from "@/lib/supabase/admin";
import { getProjectAccessContext } from "@/lib/auth";
import { requirePageAuthUser } from "@/lib/auth/page-auth";
import { usesAutoReview } from "@/lib/auto-review-computed";
import { fetchPendingAutoReviews } from "@/lib/server/auto-review-pending";
import { MemberList } from "@/components/members/MemberList";
import { AddMemberDialog } from "@/components/members/AddMemberDialog";
import { PendingAutoReviewsBanner } from "@/components/members/PendingAutoReviewsBanner";
import type { ProjectMember, Profile } from "@/lib/types";
import { requireResolvedProjectAccess } from "@/lib/project-access";
import {
  clerkMappingAccessStatesByUserId,
  projectMemberAccessState,
  type ClerkMappingAccessState,
} from "@/components/members/member-list-utils";
import { notFound } from "next/navigation";
import { Suspense } from "react";

type AdminClient = ReturnType<typeof createSupabaseAdmin>;
type MemberQueryRow = ProjectMember & { profiles: Profile };
async function loadClerkMappings(
  admin: AdminClient,
  members: readonly MemberQueryRow[],
): Promise<Map<string, ClerkMappingAccessState>> {
  if (members.length === 0) return new Map();

  const { data, error } = await admin
    .from("clerk_user_mapping")
    .select("supabase_user_id, access_sync_version, clerk_deleted")
    .in(
      "supabase_user_id",
      members.map((member) => member.user_id),
    );
  if (error) throw new Error(error.message);
  return clerkMappingAccessStatesByUserId(data);
}

function buildMemberRows(
  members: readonly MemberQueryRow[],
  mappings: Awaited<ReturnType<typeof loadClerkMappings>>,
) {
  return members.map((member) => ({
    ...member,
    accessState: projectMemberAccessState(
      member.profiles.activated_at,
      mappings.get(member.user_id),
    ),
  }));
}

export default async function MembersPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const [{ id }, user, supabase] = await Promise.all([
    params,
    requirePageAuthUser(),
    createSupabaseServer(),
  ]);

  const access = requireResolvedProjectAccess(
    await getProjectAccessContext(id, user),
  );
  if (!access.isCoordinator) notFound();

  const [membersResult, reviewsResult, projectResult] = await Promise.all([
      supabase
        .from("project_members")
        .select(
          "id, project_id, user_id, role, can_arbitrate, can_resolve, profiles(id, email, first_name, last_name, activated_at)",
        )
        .eq("project_id", id),
      supabase
        .from("field_reviews")
        .select("id", { count: "exact", head: true })
        .eq("project_id", id)
        .eq("self_verdict", "contesta_llm")
        .is("superseded_at", null)
        .is("arbitrator_id", null),
      supabase.from("projects").select("automation_mode").eq("id", id).single(),
    ]);
  const pageError = membersResult.error ?? reviewsResult.error ?? projectResult.error;
  if (pageError) throw new Error(pageError.message);

  const members = (membersResult.data ?? []) as unknown as MemberQueryRow[];
  const orphanedReviews = reviewsResult.count;
  const admin = createSupabaseAdmin();
  const mappingsByUserId = await loadClerkMappings(admin, members);
  const typedMembers = buildMemberRows(members, mappingsByUserId);

  return (
    <div className="mx-auto max-w-4xl space-y-4 p-6">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">Membros</h2>
        <AddMemberDialog projectId={id} />
      </div>
      {orphanedReviews && orphanedReviews > 0 ? (
        <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          {orphanedReviews} caso(s) aguardando arbitragem sem árbitro elegível.
          Marque ao menos um membro como <strong>Arbitra</strong> abaixo para
          alocá-los.
        </div>
      ) : null}
      {usesAutoReview(projectResult.data?.automation_mode ?? null) ? (
        <Suspense fallback={null}>
          <PendingAutoReviewsBanner
            projectId={id}
            pending={fetchPendingAutoReviews(supabase, id)}
            members={typedMembers}
          />
        </Suspense>
      ) : null}
      <MemberList
        projectId={id}
        members={typedMembers}
        currentUserId={access.userId}
      />
    </div>
  );
}
