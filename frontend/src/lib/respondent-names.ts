// Autoria exibida da resposta humana (#622). `responses.respondent_name` é
// gravado no save e congela o que o perfil tinha naquele dia — o e-mail, para
// quem só preencheu o nome depois. As leituras derivam o nome do perfil e ficam
// com a coluna como fallback (perfil sem nome, ex-membro, resposta LLM).

export interface ProfileNameParts {
  first_name: string | null;
  last_name: string | null;
}

interface AuthoredRow {
  respondent_type: string;
  respondent_id?: string | null;
  respondent_name?: string | null;
}

/** id do membro -> nome do perfil; só entra quem tem nome. */
type ProfileNames = ReadonlyMap<string, string>;

// Nome do perfil, ou `null` enquanto ele não tem nome. O trim impede que um
// nome só de espaços conte como nome.
export function profileFullName(
  profile: ProfileNameParts | null | undefined,
): string | null {
  const name = [profile?.first_name, profile?.last_name]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" ");
  return name || null;
}

// Autor que não é resposta (veredito, dúvida, sugestão, anotação, alteração de
// schema): o nome do perfil, e a parte local do e-mail enquanto ele não tem
// nome.
export function profileDisplayName(
  profile: (ProfileNameParts & { email?: string | null }) | null | undefined,
  fallback = "Anônimo",
): string {
  return profileFullName(profile) ?? (profile?.email?.split("@")[0] || fallback);
}

export function respondentDisplayName(
  row: AuthoredRow,
  names: ProfileNames,
): string | null {
  const recorded = row.respondent_name ?? null;
  if (row.respondent_type !== "humano" || !row.respondent_id) return recorded;
  return names.get(row.respondent_id) ?? recorded;
}

/** As mesmas linhas, com `respondent_name` das humanas vindo do perfil. */
export function withProfileNames<T extends AuthoredRow>(
  rows: readonly T[] | null | undefined,
  names: ProfileNames,
): T[] {
  return (rows ?? []).map((row) => ({
    ...row,
    respondent_name: respondentDisplayName(row, names),
  }));
}
