import { describe, expect, it } from "vitest";

import {
  evaluateHealth,
  formatReport,
  LIMITS,
  parseConnections,
  parseSample,
  type Backend,
  type HealthSnapshot,
} from "../../../scripts/db-health/health";

const T0 = "2026-12-01T22:42:23.000Z";
const T60 = "2026-12-01T22:43:23.000Z";

/** Leitura real de produção em 2026-12-01: 38 commits e 2 rollbacks em 60 s. */
function calmSnapshot(overrides: Partial<HealthSnapshot> = {}): HealthSnapshot {
  return {
    before: { commits: 15_015_630, rollbacks: 32_397_182, at: T0, execMs: 4_000_000 },
    after: { commits: 15_015_668, rollbacks: 32_397_184, at: T60, execMs: 4_000_300 },
    backends: [],
    connections: { used: 17, max: 120 },
    statements: [],
    statementsSince: null,
    ...overrides,
  };
}

function backend(overrides: Partial<Backend>): Backend {
  return {
    pid: 4242,
    usename: "authenticator",
    applicationName: "PostgREST 14.5",
    state: "active",
    seconds: 10,
    queryId: "123",
    query: "UPDATE responses SET answers = '{\"cpf\": \"000\"}'",
    ...overrides,
  };
}

const failing = (snapshot: HealthSnapshot) =>
  evaluateHealth(snapshot).checks.filter((c) => !c.ok).map((c) => c.name);

describe("evaluateHealth", () => {
  it("passa com a leitura de um dia comum", () => {
    const result = evaluateHealth(calmSnapshot());
    expect(result.ok).toBe(true);
    expect(result.execLoad).toEqual([{ label: "na janela de 60 s", cores: expect.closeTo(0.005) as number }]);
  });

  it("reprova o incidente de 2026-08-20: 1.695 rollbacks/s contra 0,2 commit/s", () => {
    const snapshot = calmSnapshot({
      before: { commits: 1_000, rollbacks: 29_000_000, at: T0, execMs: 0 },
      after: { commits: 1_012, rollbacks: 29_000_000 + 1_695 * 60, at: T60, execMs: 2 * 60_000 * 0.9 },
    });
    const result = evaluateHealth(snapshot);
    expect(result.ok).toBe(false);
    expect(failing(snapshot)).toEqual(["taxa de rollback na janela"]);
    expect(result.checks[0].summary).toContain("1.695,00 rollback/s");
    expect(result.execLoad[0].cores).toBeCloseTo(1.8);
  });

  it("não reprova poucos rollbacks numa madrugada, mesmo sendo a maioria", () => {
    const snapshot = calmSnapshot({
      after: { commits: 15_015_631, rollbacks: 32_397_185, at: T60, execMs: 4_000_000 },
    });
    expect(failing(snapshot)).toEqual([]);
  });

  it("não reprova muito rollback quando os commits predominam", () => {
    const snapshot = calmSnapshot({
      after: { commits: 15_015_630 + 600, rollbacks: 32_397_182 + 120, at: T60, execMs: 4_000_000 },
    });
    expect(failing(snapshot)).toEqual([]);
  });

  it("reprova no limite exato de taxa e fração", () => {
    const snapshot = calmSnapshot({
      after: {
        commits: 15_015_630 + LIMITS.rollbacksPerSecond * 60,
        rollbacks: 32_397_182 + LIMITS.rollbacksPerSecond * 60,
        at: T60,
        execMs: 4_000_000,
      },
    });
    expect(failing(snapshot)).toEqual(["taxa de rollback na janela"]);
  });

  it("reprova a janela inválida em vez de passar com zero", () => {
    const reset = calmSnapshot({ after: { commits: 3, rollbacks: 0, at: T60, execMs: 0 } });
    expect(failing(reset)).toEqual(["taxa de rollback na janela"]);
    expect(evaluateHealth(reset).checks[0].summary).toContain("medição inválida");
    expect(evaluateHealth(reset).execLoad).toEqual([]);

    const frozenClock = calmSnapshot({ after: { ...calmSnapshot().after, at: T0 } });
    expect(failing(frozenClock)).toEqual(["taxa de rollback na janela"]);
  });

  describe("desde a passada anterior", () => {
    const HOUR_AGO = "2026-12-01T21:42:23.000Z";

    it("reprova o laço de 20 min que caiu entre duas passadas, com a janela calma", () => {
      // Passada anterior uma hora antes; o laço de 2026-08-20 (1.695/s por
      // 20 min) acabou antes desta passada, cuja janela de 60 s está calma.
      const calm = calmSnapshot();
      const previous = {
        commits: calm.before.commits - 2_000,
        rollbacks: calm.before.rollbacks - 1_695 * 20 * 60,
        at: HOUR_AGO,
        execMs: 0,
      };
      const snapshot = calmSnapshot({ previous });
      expect(failing(snapshot)).toEqual(["taxa de rollback desde a passada anterior"]);
      const result = evaluateHealth(snapshot);
      expect(result.checks[1].summary).toContain("em 61 min");
      expect(result.execLoad.map((l) => l.label)).toEqual([
        "na janela de 60 s",
        "desde a passada anterior (2026-12-01 21:42 UTC)",
      ]);
    });

    it("passa com uma hora comum", () => {
      const calm = calmSnapshot();
      const previous = { commits: calm.before.commits - 2_200, rollbacks: calm.before.rollbacks - 110, at: HOUR_AGO, execMs: 0 };
      expect(failing(calmSnapshot({ previous }))).toEqual([]);
    });

    it("não reprova quando os contadores zeraram desde a passada (reset ou restart)", () => {
      const previous = { commits: 99_000_000, rollbacks: 99_000_000, at: HOUR_AGO, execMs: 0 };
      const result = evaluateHealth(calmSnapshot({ previous }));
      expect(result.ok).toBe(true);
      expect(result.checks[1].summary).toContain("contadores zerados");
      expect(result.execLoad).toHaveLength(1);
    });

    it("sem passada anterior, avalia só a janela", () => {
      expect(evaluateHealth(calmSnapshot({ previous: null })).checks.map((c) => c.name)).not.toContain(
        "taxa de rollback desde a passada anterior",
      );
    });
  });

  it("reprova consulta ativa e transação ociosa acima do limite, listando da mais velha", () => {
    const snapshot = calmSnapshot({
      backends: [
        backend({ pid: 1, seconds: LIMITS.activeQueryMinutes * 60 - 1 }),
        backend({ pid: 2, seconds: LIMITS.activeQueryMinutes * 60 }),
        backend({ pid: 3, seconds: 3_600 }),
        backend({ pid: 4, state: "idle in transaction", seconds: 30 }),
        backend({ pid: 5, state: "idle in transaction (aborted)", seconds: LIMITS.idleInTransactionMinutes * 60 }),
      ],
    });
    const result = evaluateHealth(snapshot);
    expect(failing(snapshot)).toEqual(["consultas presas", "transações ociosas abertas"]);
    expect(result.checks[1].details.map((b) => b.pid)).toEqual([3, 2]);
    expect(result.checks[2].details.map((b) => b.pid)).toEqual([5]);
  });

  it("reprova conexões a partir de 80% de max_connections", () => {
    expect(failing(calmSnapshot({ connections: { used: 95, max: 120 } }))).toEqual([]);
    expect(failing(calmSnapshot({ connections: { used: 96, max: 120 } }))).toEqual(["conexões"]);
    expect(failing(calmSnapshot({ connections: { used: 0, max: 0 } }))).toEqual(["conexões"]);
  });
});

describe("parseSample", () => {
  it("lê a linha da API e o arquivo de estado gravado pelo próprio script", () => {
    const fromApi = parseSample({ commits: 10, rollbacks: 2, at: "2026-12-01 22:42:23.238545+00", exec_ms: 5.5 });
    expect(fromApi).toEqual({ commits: 10, rollbacks: 2, at: "2026-12-01T22:42:23.238Z", execMs: 5.5 });
    expect(parseSample(JSON.parse(JSON.stringify(fromApi)))).toEqual(fromApi);
  });

  it("recusa forma inesperada em vez de inventar zero", () => {
    expect(parseSample(null)).toBeNull();
    expect(parseSample(undefined)).toBeNull();
    expect(parseSample({ commits: 1, rollbacks: 1, at: "ontem", execMs: 0 })).toBeNull();
    expect(parseSample({ commits: "x", rollbacks: 1, at: T0, execMs: 0 })).toBeNull();
    expect(parseSample({ commits: 1, rollbacks: 1, at: T0 })).toBeNull();
  });
});

describe("parseConnections", () => {
  it("lê a contagem e recusa linha ausente ou sem max_connections", () => {
    expect(parseConnections({ used: 17, max: 120 })).toEqual({ used: 17, max: 120 });
    expect(parseConnections(undefined)).toBeNull();
    expect(parseConnections({ used: 17 })).toBeNull();
    expect(parseConnections({ used: "x", max: 120 })).toBeNull();
    expect(parseConnections({ used: 1, max: 0 })).toBeNull();
  });
});

describe("formatReport", () => {
  const snapshot = calmSnapshot({
    backends: [backend({ seconds: 600 })],
    statements: [
      { queryId: "-782", calls: 33_223_040, totalMs: 1_264_337_000, meanMs: 0.04, query: "select set_config($1)" },
    ],
    statementsSince: "2026-03-16T17:29:25Z",
  });

  it("mostra o texto das consultas na execução local", () => {
    const report = formatReport(evaluateHealth(snapshot), { redact: false });
    expect(report).toMatch(/^Saúde do Postgres: FALHA/);
    expect(report).toContain("FALHA  consultas presas: 1 há >= 5 min");
    expect(report).toContain("UPDATE responses SET");
    expect(report).toContain("select set_config($1)");
    expect(report).toContain("acumulado desde 2026-03-16");
  });

  it("não deixa texto de consulta no relatório do Actions, que é público", () => {
    const report = formatReport(evaluateHealth(snapshot), { redact: true });
    expect(report).not.toContain("UPDATE");
    expect(report).not.toContain("cpf");
    expect(report).not.toContain("set_config");
    expect(report).toContain("query_id 123");
    expect(report).toContain("queryid -782");
  });

  it("abre com OK quando nada reprova", () => {
    expect(formatReport(evaluateHealth(calmSnapshot()), { redact: true })).toMatch(/^Saúde do Postgres: OK\n/);
  });
});
