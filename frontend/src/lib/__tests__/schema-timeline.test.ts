import { describe, it, expect } from "vitest";
import {
  reconstructSnapshotsByVersion,
  buildTimelineFromPersistedVersions,
  type LogEntryRow,
  type EnrichedEntry,
  type PersistedLogEntryRow,
} from "@/lib/schema-timeline";
import { computeFieldHash, diffFields } from "@/lib/schema-utils";
import type { PydanticField } from "@/lib/types";


function logRow(overrides: Partial<LogEntryRow>): LogEntryRow {
  return {
    id: "log1",
    field_name: "campo1",
    before_value: {},
    after_value: {},
    created_at: "2026-01-01T00:00:00.000Z",
    change_type: null,
    ...overrides,
  };
}

describe("reconstructSnapshotsByVersion", () => {
  it("reverte add + patch e reconstrói os 3 snapshots intermediários", () => {
    const currentFields: PydanticField[] = [
      {
        id: "00000000-0000-4000-8000-000000000001",
        name: "campo1",
        type: "text",
        options: null,
        description: "v2",
      },
    ];

    const addEntry: EnrichedEntry = {
      id: "e1",
      field_name: "campo1",
      before: {},
      after: { type: "text", description: "v1" },
      createdAt: 1000,
      changeType: "minor",
      version: { major: 0, minor: 2, patch: 0 },
    };
    const patchEntry: EnrichedEntry = {
      id: "e2",
      field_name: "campo1",
      before: { description: "v1" },
      after: { description: "v2" },
      createdAt: 2000,
      changeType: "patch",
      version: { major: 0, minor: 2, patch: 1 },
    };

    const snapByVersion = reconstructSnapshotsByVersion(
      currentFields,
      [addEntry, patchEntry],
      { major: 0, minor: 2, patch: 1 },
    );

    expect(snapByVersion.get("0.2.1")?.get("campo1")?.description).toBe("v2");
    expect(snapByVersion.get("0.2.0")?.get("campo1")?.description).toBe("v1");
    expect(snapByVersion.get("0.1.0")?.has("campo1")).toBe(false);
  });

  it("sem entries, o único snapshot é o estado atual na versão inicial", () => {
    const currentFields: PydanticField[] = [
      {
        id: "00000000-0000-4000-8000-000000000002",
        name: "campo1",
        type: "text",
        options: null,
        description: "v1",
      },
    ];
    const snapByVersion = reconstructSnapshotsByVersion(currentFields, [], {
      major: 0,
      minor: 1,
      patch: 0,
    });
    expect(snapByVersion.size).toBe(1);
    expect(snapByVersion.get("0.1.0")?.get("campo1")?.description).toBe("v1");
  });
});

// A revisão da pergunta entra no hash, e o backfill reconstrói o hash de cada
// versão a partir do before/after do log: sem o contador registrado ali, a
// versão anterior à revisão sairia com o hash da posterior.
describe("buildTimelineFromPersistedVersions: revisão da pergunta", () => {
  it("cada versão tem o hash do seu contador, e o nulo do log vale como ausente", () => {
    const [entry] = diffFields(
      [{ id: "00000000-0000-4000-8000-000000000004", name: "campo1", type: "text", options: null, description: "d", help_text: "a" }],
      [{ id: "00000000-0000-4000-8000-000000000004", name: "campo1", type: "text", options: null, description: "d", help_text: "b", question_revision: 1 }],
    );
    const rows: PersistedLogEntryRow[] = [
      {
        ...logRow({ id: "e1", after_value: { type: "text", description: "d", help_text: "a" }, change_type: "minor" }),
        version_major: 0,
        version_minor: 2,
        version_patch: 0,
      },
      {
        ...logRow({
          id: "e2",
          before_value: entry.before_value,
          after_value: entry.after_value,
          created_at: "2026-01-02T00:00:00.000Z",
          change_type: "patch",
        }),
        version_major: 0,
        version_minor: 2,
        version_patch: 1,
      },
    ];
    const current: PydanticField[] = [
      { id: "00000000-0000-4000-8000-000000000004", name: "campo1", type: "text", options: null, description: "d", help_text: "b", question_revision: 1 },
    ];
    const timeline = buildTimelineFromPersistedVersions(rows, current, { major: 0, minor: 2, patch: 1 });
    expect(timeline.status).toBe("ok");
    if (timeline.status !== "ok") return;
    expect(timeline.hashesByVersion.get("0.2.1")?.campo1).toBe(
      computeFieldHash("campo1", "text", null, "d", 1),
    );
    expect(timeline.hashesByVersion.get("0.2.0")?.campo1).toBe(
      computeFieldHash("campo1", "text", null, "d"),
    );
  });
});

describe("buildTimelineFromPersistedVersions", () => {
  // Campo em dois estados: "v1" foi adicionado numa versão e virou "v2" na
  // seguinte. Os hashes por versão distinguem as duas épocas.
  const currentFields: PydanticField[] = [
    {
      id: "00000000-0000-4000-8000-000000000003",
      name: "campo1",
      type: "text",
      options: null,
      description: "v2",
    },
  ];
  const hashV1 = computeFieldHash("campo1", "text", null, "v1");
  const hashV2 = computeFieldHash("campo1", "text", null, "v2");

  function persistedRow(overrides: Partial<PersistedLogEntryRow>): PersistedLogEntryRow {
    return {
      ...logRow({}),
      version_major: null,
      version_minor: null,
      version_patch: null,
      ...overrides,
    };
  }

  const addV1 = persistedRow({
    id: "e1",
    before_value: {},
    after_value: { type: "text", description: "v1" },
    created_at: "2026-05-01T00:00:00.000Z",
    change_type: "minor",
    version_major: 0,
    version_minor: 11,
    version_patch: 0,
  });
  const patchV2 = persistedRow({
    id: "e2",
    before_value: { description: "v1" },
    after_value: { description: "v2" },
    created_at: "2026-05-02T00:00:00.000Z",
    change_type: "patch",
    version_major: 0,
    version_minor: 11,
    version_patch: 1,
  });

  it("usa a versão gravada no log, e não a recontada pelas mudanças", () => {
    const timeline = buildTimelineFromPersistedVersions([addV1, patchV2], currentFields, {
      major: 0,
      minor: 11,
      patch: 1,
    });
    expect(timeline.status).toBe("ok");
    if (timeline.status !== "ok") return;
    expect(timeline.hashesByVersion.get("0.11.1")?.campo1).toBe(hashV2);
    expect(timeline.hashesByVersion.get("0.11.0")?.campo1).toBe(hashV1);
    // Recontar as mudanças a partir de 0.1.0 daria 0.2.0/0.2.1, e a versão
    // gravada numa resposta não encontraria a sua.
    expect(timeline.hashesByVersion.has("0.2.1")).toBe(false);
  });

  it("sintetiza o prefixo pré-versionamento e reancora na primeira versão gravada", () => {
    const legacyAdd = persistedRow({
      id: "e0",
      before_value: {},
      after_value: { type: "text", description: "v0" },
      created_at: "2026-01-01T00:00:00.000Z",
      change_type: null,
    });
    const timeline = buildTimelineFromPersistedVersions(
      [legacyAdd, addV1, patchV2],
      currentFields,
      { major: 0, minor: 11, patch: 1 },
    );
    expect(timeline.status).toBe("ok");
    if (timeline.status !== "ok") return;
    // Entry NULL sintetiza 0.2.0 (bump minor sobre 0.1.0); as gravadas mandam.
    expect(timeline.hashesByVersion.has("0.2.0")).toBe(true);
    expect(timeline.hashesByVersion.get("0.11.0")?.campo1).toBe(hashV1);
    expect(timeline.hashesByVersion.get("0.11.1")?.campo1).toBe(hashV2);
  });

  // Duas propriedades da síntese que um prefixo de uma só entry não distingue:
  // ela ACUMULA ao longo do prefixo (não recomeça de 0.1.0 a cada entry) e
  // REANCORA na última versão vista, de modo que uma entry NULL depois de uma
  // gravada continua de lá. Sem isso a síntese voltaria para a casa dos 0.2.x
  // depois de uma persistida 0.11.0 e a própria auditoria de ordem acusaria
  // retrocesso — a timeline inteira do projeto viraria achado.
  it("a síntese acumula ao longo do prefixo e reancora na última versão gravada", () => {
    const rows: PersistedLogEntryRow[] = [
      persistedRow({
        id: "a",
        before_value: {},
        after_value: { type: "text", description: "v0" },
        created_at: "2026-01-01T00:00:00.000Z",
        change_type: "minor",
      }),
      persistedRow({
        id: "b",
        before_value: { description: "v0" },
        after_value: { description: "v1" },
        created_at: "2026-01-02T00:00:00.000Z",
        change_type: "patch",
      }),
      persistedRow({
        id: "c",
        before_value: { description: "v1" },
        after_value: { description: "v2" },
        created_at: "2026-05-01T00:00:00.000Z",
        change_type: "patch",
        version_major: 0,
        version_minor: 11,
        version_patch: 0,
      }),
      persistedRow({
        id: "d",
        field_name: "campo2",
        before_value: { description: "x" },
        after_value: { description: "y" },
        created_at: "2026-05-02T00:00:00.000Z",
        change_type: "patch",
      }),
    ];
    const timeline = buildTimelineFromPersistedVersions(rows, currentFields, {
      major: 0,
      minor: 11,
      patch: 1,
    });
    expect(timeline.status).toBe("ok");
    if (timeline.status !== "ok") return;
    // Prefixo acumulado: minor → 0.2.0, patch → 0.2.1.
    expect([...timeline.hashesByVersion.keys()]).toEqual(
      expect.arrayContaining(["0.2.0", "0.2.1", "0.11.0"]),
    );
    // A entry NULL após a gravada continua de 0.11.0, não de 0.2.1.
    expect(timeline.hashesByVersion.has("0.11.1")).toBe(true);
    expect(timeline.hashesByVersion.has("0.2.2")).toBe(false);
  });

  it("acusa versão que retrocede em (created_at, id) em vez de reconstruir", () => {
    const retrocede = persistedRow({
      id: "e3",
      before_value: { description: "v2" },
      after_value: { description: "v3" },
      created_at: "2026-05-03T00:00:00.000Z",
      version_major: 0,
      version_minor: 10,
      version_patch: 0,
    });
    const timeline = buildTimelineFromPersistedVersions(
      [addV1, patchV2, retrocede],
      currentFields,
      { major: 0, minor: 11, patch: 1 },
    );
    expect(timeline.status).toBe("non_monotonic");
  });

  // O critério é não-decrescente, não estritamente crescente: um lote de save
  // grava várias entries na MESMA versão e isso é o caso normal. Sem este
  // teste, endurecer a guarda para "estritamente crescente" passaria batido e
  // reprovaria todo projeto que salva mais de um campo por vez.
  it("aceita várias entries na mesma versão (lote de um save)", () => {
    const mesmoLote = persistedRow({
      id: "e2b",
      field_name: "campo2",
      before_value: {},
      after_value: { type: "text", description: "outro" },
      created_at: "2026-05-02T00:00:00.000Z",
      change_type: "patch",
      version_major: 0,
      version_minor: 11,
      version_patch: 1,
    });
    const timeline = buildTimelineFromPersistedVersions(
      [addV1, patchV2, mesmoLote],
      currentFields,
      { major: 0, minor: 11, patch: 1 },
    );
    expect(timeline.status).toBe("ok");
  });

  it("acusa projeto cuja versão corrente está atrás da última entry do log", () => {
    const timeline = buildTimelineFromPersistedVersions([addV1, patchV2], currentFields, {
      major: 0,
      minor: 10,
      patch: 0,
    });
    expect(timeline.status).toBe("current_behind_log");
  });

  it("ancora o snapshot atual na versão do projeto quando ela está à frente do log", () => {
    const timeline = buildTimelineFromPersistedVersions([addV1, patchV2], currentFields, {
      major: 1,
      minor: 0,
      patch: 0,
    });
    expect(timeline.status).toBe("ok");
    if (timeline.status !== "ok") return;
    expect(timeline.hashesByVersion.get("1.0.0")?.campo1).toBe(hashV2);
    expect(timeline.hashesByVersion.get("0.11.0")?.campo1).toBe(hashV1);
  });
});
