import { describe, expect, test } from "bun:test";
import type { z } from "zod";
import {
  AgentRunnerInputSchema,
  TurnAckSchema,
  TurnEndedSchema,
  TurnEventSchema,
  TurnStartedSchema,
  TurnStartSchema,
  TurnStopSchema,
} from "./agent-events.ts";
import {
  CapacityMessageSchema,
  ControlPlaneMessageSchema,
  EnvRequestSchema,
  EnvResponseSchema,
  HeartbeatSchema,
  HostMessageSchema,
  HuskStateReportSchema,
  JobAckSchema,
  JobMessageSchema,
  JobResultMessageSchema,
  RegisterAcceptedSchema,
  RegisterRejectedSchema,
  RegisterSchema,
  StreamCloseSchema,
  StreamCreditSchema,
  StreamOpenSchema,
  TerminalResizeSchema,
  TokenRequestSchema,
  TokenResponseSchema,
} from "./host-protocol.ts";
import {
  RelayTokenRequestSchema,
  RelayTokenResponseSchema,
  relayTokenStatus,
} from "./husk.ts";
import {
  GithubTokenRequestSchema,
  GithubTokenResponseSchema,
  generateTurnToken,
  ProjectSchema,
  TurnTokenClaimsSchema,
  TurnTokenResponseSchema,
  TurnTokenSchema,
} from "./projects.ts";
import {
  decodeControlPlaneMessage,
  decodeHostMessage,
  decodeStreamFrame,
  encodeStreamFrame,
  ProtocolError,
} from "./wire.ts";

const at = "2026-12-10T02:15:54.498Z";
const token = generateTurnToken();
const project = {
  id: "project-1",
  repo: "ceceradio/holographic-donkey",
  baseBranch: "main",
  huskSize: { cpus: 2, memoryMiB: 2048, diskGiB: 10 },
  githubIdentity: "creator",
};

// Each message with one valid example and one malformed copy of it. Every
// malformed example breaks one thing a sender could plausibly get wrong.
const cases: [string, z.ZodType, unknown, unknown][] = [
  // Host protocol: connection
  [
    "register",
    RegisterSchema,
    {
      type: "register",
      hostId: "chocolate",
      hostAgentVersion: "0.1.0",
      protocolVersion: 1,
      husks: [{ huskId: "husk-1", state: "paused" }],
    },
    {
      type: "register",
      hostId: "chocolate",
      hostAgentVersion: "0.1.0",
      protocolVersion: "1",
      husks: [],
    },
  ],
  [
    "register.accepted",
    RegisterAcceptedSchema,
    { type: "register.accepted", heartbeatIntervalMs: 10000 },
    { type: "register.accepted" },
  ],
  [
    "register.rejected",
    RegisterRejectedSchema,
    {
      type: "register.rejected",
      reason: "incompatible-protocol",
      message: "needs version 1",
      requiredProtocolVersion: 1,
    },
    { type: "register.rejected", reason: "too old", message: "no" },
  ],
  [
    "heartbeat",
    HeartbeatSchema,
    { type: "heartbeat", sentAt: at },
    { type: "heartbeat", sentAt: "yesterday" },
  ],
  [
    "capacity",
    CapacityMessageSchema,
    {
      type: "capacity",
      capacity: {
        cpus: { total: 16, free: 12 },
        memoryMiB: { total: 63488, free: 40000 },
        diskGiB: { total: 50, free: 30 },
        gpus: [{ id: "0000:06:00.0", model: "RTX 3060", free: true }],
      },
    },
    {
      type: "capacity",
      capacity: {
        cpus: { total: 16, free: 12 },
        memoryMiB: { total: 63488, free: 40000 },
        diskGiB: { total: 50, free: 30 },
      },
    },
  ],
  // Host protocol: jobs
  [
    "job (spawn)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-1",
      job: {
        kind: "spawn",
        huskId: "husk-1",
        project,
        template: "template-project-1",
        size: project.huskSize,
        gpus: 0,
      },
    },
    {
      type: "job",
      job: {
        kind: "spawn",
        huskId: "husk-1",
        project,
        template: "t",
        size: project.huskSize,
        gpus: 0,
      },
    },
  ],
  [
    "job (pause)",
    JobMessageSchema,
    { type: "job", jobId: "job-2", job: { kind: "pause", huskId: "husk-1" } },
    { type: "job", jobId: "job-2", job: { kind: "pause" } },
  ],
  [
    "job (wake)",
    JobMessageSchema,
    { type: "job", jobId: "job-3", job: { kind: "wake", huskId: "husk-1" } },
    { type: "job", jobId: "job-3", job: { kind: "resume", huskId: "husk-1" } },
  ],
  [
    "job (delete)",
    JobMessageSchema,
    { type: "job", jobId: "job-4", job: { kind: "delete", huskId: "husk-1" } },
    { type: "job", jobId: "", job: { kind: "delete", huskId: "husk-1" } },
  ],
  [
    "job (spawn with restoreFrom)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-7",
      job: {
        kind: "spawn",
        huskId: "husk-2",
        project,
        template: "template-project-1",
        size: project.huskSize,
        gpus: 0,
        restoreFrom: "husk-1",
      },
    },
    {
      type: "job",
      jobId: "job-7",
      job: {
        kind: "spawn",
        huskId: "husk-2",
        project,
        template: "template-project-1",
        size: project.huskSize,
        gpus: 0,
        restoreFrom: "",
      },
    },
  ],
  [
    "job (stop)",
    JobMessageSchema,
    { type: "job", jobId: "job-8", job: { kind: "stop", huskId: "husk-1" } },
    { type: "job", jobId: "job-8", job: { kind: "stop" } },
  ],
  [
    "job (delete with keepBackup)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-9",
      job: { kind: "delete", huskId: "husk-1", keepBackup: true },
    },
    {
      type: "job",
      jobId: "job-9",
      job: { kind: "delete", huskId: "husk-1", keepBackup: "yes" },
    },
  ],
  [
    "job.result (spawn)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-7",
      result: {
        ok: true,
        output: { kind: "spawn", huskId: "husk-2", restored: true },
      },
    },
    {
      type: "job.result",
      jobId: "job-7",
      result: { ok: true, output: { kind: "spawn", huskId: "husk-2" } },
    },
  ],
  [
    "job.result (stop)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-8",
      result: {
        ok: true,
        output: {
          kind: "stop",
          huskId: "husk-1",
          backup: { bytes: 52_428_800, dropped: ["untracked"] },
        },
      },
    },
    {
      type: "job.result",
      jobId: "job-8",
      result: { ok: true, output: { kind: "stop", huskId: "husk-1" } },
    },
  ],
  [
    "job.result (stop without a backup)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-8",
      result: {
        ok: true,
        output: { kind: "stop", huskId: "husk-1", backup: null },
      },
    },
    {
      type: "job.result",
      jobId: "job-8",
      result: {
        ok: true,
        output: {
          kind: "stop",
          huskId: "husk-1",
          backup: { bytes: -1, dropped: [] },
        },
      },
    },
  ],
  [
    "job.result (no-template)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-7",
      result: {
        ok: false,
        error: {
          code: "no-template",
          message: "template tpl-1a2b3c4d was made from another husk-base",
        },
      },
    },
    {
      type: "job.result",
      jobId: "job-7",
      result: {
        ok: false,
        error: { code: "template-missing", message: "no template" },
      },
    },
  ],
  [
    "job (exec)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-5",
      job: {
        kind: "exec",
        huskId: "husk-1",
        command: ["git", "status"],
        cwd: "/root/repo",
      },
    },
    {
      type: "job",
      jobId: "job-5",
      job: { kind: "exec", huskId: "husk-1", command: "git status" },
    },
  ],
  [
    "job (build-template)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-6",
      job: {
        kind: "build-template",
        project,
        baseCommit: "a".repeat(40),
        secretsVersion: 0,
      },
    },
    {
      type: "job",
      jobId: "job-6",
      job: {
        kind: "build-template",
        project,
        baseCommit: "main",
        secretsVersion: 0,
      },
    },
  ],
  [
    "job (build-template without a secrets version)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-6",
      job: {
        kind: "build-template",
        project,
        baseCommit: "a".repeat(40),
        secretsVersion: 3,
      },
    },
    {
      type: "job",
      jobId: "job-6",
      job: { kind: "build-template", project, baseCommit: "a".repeat(40) },
    },
  ],
  [
    "job (build-template with a negative secrets version)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-6",
      job: {
        kind: "build-template",
        project,
        baseCommit: "a".repeat(40),
        secretsVersion: 1,
      },
    },
    {
      type: "job",
      jobId: "job-6",
      job: {
        kind: "build-template",
        project,
        baseCommit: "a".repeat(40),
        secretsVersion: -1,
      },
    },
  ],
  [
    "job (build-template with a fractional secrets version)",
    JobMessageSchema,
    {
      type: "job",
      jobId: "job-6",
      job: {
        kind: "build-template",
        project,
        baseCommit: "a".repeat(40),
        secretsVersion: 1,
      },
    },
    {
      type: "job",
      jobId: "job-6",
      job: {
        kind: "build-template",
        project,
        baseCommit: "a".repeat(40),
        secretsVersion: 1.5,
      },
    },
  ],
  [
    "job.result (build-template)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-6",
      result: {
        ok: true,
        output: { kind: "build-template", template: "template-project-1" },
      },
    },
    {
      type: "job.result",
      jobId: "job-6",
      result: { ok: true, output: { kind: "build-template" } },
    },
  ],
  [
    "job.result (failed build-template)",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-6",
      result: {
        ok: false,
        error: {
          code: "internal",
          message: ".agents/setup failed with exit code 1",
        },
      },
    },
    {
      type: "job.result",
      jobId: "job-6",
      result: { ok: false, error: { code: "internal", message: "" } },
    },
  ],
  [
    "job.result",
    JobResultMessageSchema,
    {
      type: "job.result",
      jobId: "job-5",
      result: {
        ok: true,
        output: {
          kind: "exec",
          huskId: "husk-1",
          exitCode: 0,
          stdout: "",
          stderr: "",
        },
      },
    },
    {
      type: "job.result",
      jobId: "job-5",
      result: { ok: false, output: { kind: "pause", huskId: "husk-1" } },
    },
  ],
  [
    "job.ack",
    JobAckSchema,
    { type: "job.ack", jobId: "job-5" },
    { type: "job.ack", jobId: 5 },
  ],
  // Host protocol: husk state
  [
    "husk.state",
    HuskStateReportSchema,
    {
      type: "husk.state",
      huskId: "husk-1",
      state: "failed",
      reason: "disk full",
      at,
    },
    { type: "husk.state", huskId: "husk-1", state: "failed", at },
  ],
  // Host protocol: streams
  [
    "stream.open (terminal)",
    StreamOpenSchema,
    {
      type: "stream.open",
      kind: "terminal",
      channelId: 1,
      huskId: "husk-1",
      session: "dev",
      cols: 80,
      rows: 24,
    },
    {
      type: "stream.open",
      kind: "terminal",
      channelId: 1,
      huskId: "husk-1",
      session: "dev",
    },
  ],
  [
    "stream.open (portal)",
    StreamOpenSchema,
    {
      type: "stream.open",
      kind: "portal",
      channelId: 2,
      huskId: "husk-1",
      port: 3000,
    },
    {
      type: "stream.open",
      kind: "portal",
      channelId: 2,
      huskId: "husk-1",
      port: 70000,
    },
  ],
  [
    "stream.open (agent-events)",
    StreamOpenSchema,
    {
      type: "stream.open",
      kind: "agent-events",
      channelId: 3,
      huskId: "husk-1",
    },
    {
      type: "stream.open",
      kind: "agent-events",
      channelId: 0,
      huskId: "husk-1",
    },
  ],
  [
    "stream.close",
    StreamCloseSchema,
    { type: "stream.close", channelId: 1, reason: "husk paused" },
    { type: "stream.close", channelId: 1.5 },
  ],
  [
    "stream.credit",
    StreamCreditSchema,
    { type: "stream.credit", channelId: 1, bytes: 4096 },
    { type: "stream.credit", channelId: 1, bytes: -4096 },
  ],
  [
    "terminal.resize",
    TerminalResizeSchema,
    { type: "terminal.resize", channelId: 1, cols: 120, rows: 40 },
    { type: "terminal.resize", channelId: 1, cols: 0, rows: 40 },
  ],
  // Host protocol: token relay
  [
    "token.request (turn)",
    TokenRequestSchema,
    {
      type: "token.request",
      requestId: "r1",
      huskId: "husk-1",
      request: { kind: "turn" },
    },
    { type: "token.request", requestId: "r1", request: { kind: "turn" } },
  ],
  [
    "token.request (github)",
    TokenRequestSchema,
    {
      type: "token.request",
      requestId: "r2",
      huskId: "husk-1",
      request: {
        kind: "github",
        repo: "ceceradio/holographic-donkey",
        permission: "write",
      },
    },
    {
      type: "token.request",
      requestId: "r2",
      huskId: "husk-1",
      request: {
        kind: "github",
        repo: "holographic-donkey",
        permission: "write",
      },
    },
  ],
  [
    "token.response",
    TokenResponseSchema,
    {
      type: "token.response",
      requestId: "r1",
      response: { ok: true, kind: "turn", token, expiresAt: at },
    },
    {
      type: "token.response",
      requestId: "r1",
      response: {
        ok: true,
        kind: "turn",
        token: "sk-ant-api03-real-key",
        expiresAt: at,
      },
    },
  ],
  // Agent events
  [
    "turn.start",
    TurnStartSchema,
    {
      type: "turn.start",
      threadId: "thread-1",
      turnId: "turn-1",
      senderUserId: "user-alice",
      text: "Fix the login bug",
      resumeSessionId: null,
    },
    {
      type: "turn.start",
      threadId: "thread-1",
      turnId: "turn-1",
      senderUserId: "user-alice",
      text: "Fix the login bug",
    },
  ],
  [
    "turn.stop",
    TurnStopSchema,
    { type: "turn.stop", turnId: "turn-1", outcome: { status: "cancelled" } },
    { type: "turn.stop", turnId: "turn-1", outcome: { status: "completed" } },
  ],
  [
    "turn.ack",
    TurnAckSchema,
    { type: "turn.ack", turnId: "turn-1" },
    { type: "turn.ack" },
  ],
  [
    "turn.started",
    TurnStartedSchema,
    {
      type: "turn.started",
      turnId: "turn-1",
      threadId: "thread-1",
      senderUserId: "user-alice",
    },
    { type: "turn.started", turnId: "turn-1", threadId: "thread-1" },
  ],
  [
    "turn.event",
    TurnEventSchema,
    {
      type: "turn.event",
      turnId: "turn-1",
      event: { type: "future_event", x: 1 },
    },
    { type: "turn.event", turnId: "turn-1", event: { type: "assistant" } },
  ],
  [
    "turn.ended",
    TurnEndedSchema,
    {
      type: "turn.ended",
      turnId: "turn-1",
      outcome: { status: "failed", reason: "credential rejected" },
    },
    { type: "turn.ended", turnId: "turn-1", outcome: { status: "failed" } },
  ],
  // In-husk relay endpoint
  [
    "relay POST /token body (turn)",
    RelayTokenRequestSchema,
    { kind: "turn" },
    { kind: "turn", huskId: "husk-2" },
  ],
  [
    "relay POST /token body (github)",
    RelayTokenRequestSchema,
    {
      kind: "github",
      repo: "ceceradio/holographic-donkey",
      permission: "read",
    },
    { kind: "github", repo: "holographic-donkey", permission: "read" },
  ],
  [
    "relay POST /token response",
    RelayTokenResponseSchema,
    { ok: true, kind: "turn", token, expiresAt: at },
    { ok: true, kind: "turn", token: "not-a-turn-token", expiresAt: at },
  ],
  // Projects and identities
  ["project", ProjectSchema, project, { ...project, githubIdentity: "app" }],
  ["turn token", TurnTokenSchema, token, "eyJhbGciOiJIUzI1NiJ9.e30.sig"],
  [
    "turn token claims",
    TurnTokenClaimsSchema,
    {
      turnId: "turn-1",
      threadId: "thread-1",
      senderUserId: "user-alice",
      expiresAt: at,
    },
    { turnId: "turn-1", threadId: "thread-1", expiresAt: at },
  ],
  [
    "turn token response",
    TurnTokenResponseSchema,
    { token, expiresAt: at },
    { token },
  ],
  // Host protocol: secrets
  [
    "env.request",
    EnvRequestSchema,
    { type: "env.request", requestId: "env-1", huskId: "husk-1" },
    { type: "env.request", requestId: "env-1" },
  ],
  [
    "env.response",
    EnvResponseSchema,
    {
      type: "env.response",
      requestId: "env-1",
      ok: true,
      entries: [{ name: "NPM_TOKEN", value: "test-token-not-real" }],
    },
    {
      type: "env.response",
      requestId: "env-1",
      ok: true,
      entries: [{ name: "NPM-TOKEN", value: "test-token-not-real" }],
    },
  ],
  [
    "env.response (a name twice)",
    EnvResponseSchema,
    { type: "env.response", requestId: "env-1", ok: true, entries: [] },
    {
      type: "env.response",
      requestId: "env-1",
      ok: true,
      entries: [
        { name: "A", value: "1" },
        { name: "A", value: "2" },
      ],
    },
  ],
  [
    "env.response (error)",
    EnvResponseSchema,
    {
      type: "env.response",
      requestId: "env-1",
      ok: false,
      error: { code: "husk-not-found", message: "This host has no such husk." },
    },
    {
      type: "env.response",
      requestId: "env-1",
      ok: false,
      error: { code: "no-active-turn", message: "no" },
    },
  ],
  [
    "GitHub token request",
    GithubTokenRequestSchema,
    { repo: "ceceradio/holographic-donkey", permission: "read" },
    { repo: "ceceradio/holographic-donkey", permission: "admin" },
  ],
  [
    "GitHub token response",
    GithubTokenResponseSchema,
    {
      token: "ghs_x",
      expiresAt: at,
      identity: { kind: "bot", login: "hd[bot]" },
    },
    { token: "ghs_x", expiresAt: at, identity: { kind: "bot" } },
  ],
];

describe("every message has a validator", () => {
  for (const [name, schema, valid, malformed] of cases) {
    test(`${name} accepts a valid example and rejects a malformed one`, () => {
      expect(schema.safeParse(valid).success).toBe(true);
      expect(schema.safeParse(malformed).success).toBe(false);
    });
  }
});

test("the direction unions accept only their own side's messages", () => {
  const register = cases[0]?.[2];
  const job = cases[5]?.[2];
  expect(HostMessageSchema.safeParse(register).success).toBe(true);
  expect(ControlPlaneMessageSchema.safeParse(register).success).toBe(false);
  expect(ControlPlaneMessageSchema.safeParse(job).success).toBe(true);
  expect(HostMessageSchema.safeParse(job).success).toBe(false);
  expect(
    AgentRunnerInputSchema.safeParse({
      type: "turn.ended",
      turnId: "t",
      outcome: { status: "completed" },
    }).success,
  ).toBe(false);
});

test("env messages travel only from the host agent to the control plane and back", () => {
  const request = { type: "env.request", requestId: "env-1", huskId: "h" };
  const response = {
    type: "env.response",
    requestId: "env-1",
    ok: true,
    entries: [],
  };
  expect(HostMessageSchema.safeParse(request).success).toBe(true);
  expect(ControlPlaneMessageSchema.safeParse(request).success).toBe(false);
  expect(ControlPlaneMessageSchema.safeParse(response).success).toBe(true);
  expect(HostMessageSchema.safeParse(response).success).toBe(false);
});

test("restoreFrom takes only a husk ID, never a path", () => {
  const job = (restoreFrom: string) => ({
    type: "job",
    jobId: "job-7",
    job: {
      kind: "spawn",
      huskId: "husk-2",
      project,
      template: "template-project-1",
      size: project.huskSize,
      gpus: 0,
      restoreFrom,
    },
  });
  for (const id of ["husk-1", "0b9f6c2e-4a7d-4e1b-9c3a-2f5d8e6b1a90", "a_b"]) {
    expect(JobMessageSchema.safeParse(job(id)).success).toBe(true);
  }
  for (const id of [
    "../jobs.json",
    "..",
    ".",
    "/etc/passwd",
    "a/b",
    "a\\b",
    "husk-1.bak",
    "~husk",
    "husk 1",
    "husk-1\n",
    "a".repeat(129),
  ]) {
    expect(JobMessageSchema.safeParse(job(id)).success).toBe(false);
  }
});

test("a job's huskId is never a path", () => {
  const ok = (job: object) =>
    JobMessageSchema.safeParse({ type: "job", jobId: "job-1", job }).success;
  for (const huskId of ["../jobs.json", "/etc/passwd", "a/b", "husk-1.bak"]) {
    expect(ok({ kind: "stop", huskId })).toBe(false);
    expect(ok({ kind: "delete", huskId, keepBackup: true })).toBe(false);
    expect(ok({ kind: "wake", huskId })).toBe(false);
  }
  expect(ok({ kind: "stop", huskId: "husk-1" })).toBe(true);
  expect(
    ok({ kind: "delete", huskId: "0b9f6c2e-4a7d-4e1b-9c3a-2f5d8e6b1a90" }),
  ).toBe(true);
  expect(
    JobResultMessageSchema.safeParse({
      type: "job.result",
      jobId: "job-1",
      result: {
        ok: true,
        output: { kind: "stop", huskId: "../jobs.json", backup: null },
      },
    }).success,
  ).toBe(false);
});

test("husk reports refuse a path as a husk ID, but token and env requests take a build job ID", () => {
  expect(
    HuskStateReportSchema.safeParse({
      type: "husk.state",
      huskId: "../jobs.json",
      state: "running",
      at,
    }).success,
  ).toBe(false);
  expect(
    RegisterSchema.safeParse({
      type: "register",
      hostId: "chocolate",
      hostAgentVersion: "0.0.0",
      protocolVersion: 4,
      husks: [{ huskId: "../jobs.json", state: "stopped" }],
    }).success,
  ).toBe(false);
  // In a build-template job, huskId holds the build job's ID, which can
  // contain ":".
  expect(
    TokenRequestSchema.safeParse({
      type: "token.request",
      requestId: "token-1",
      huskId: "build:abc",
      request: { kind: "github", repo: project.repo, permission: "read" },
    }).success,
  ).toBe(true);
  expect(
    EnvRequestSchema.safeParse({
      type: "env.request",
      requestId: "env-1",
      huskId: "build:abc",
    }).success,
  ).toBe(true);
});

test("a stop output names only the known dropped parts", () => {
  const result = (dropped: string[]) => ({
    type: "job.result",
    jobId: "job-8",
    result: {
      ok: true,
      output: { kind: "stop", huskId: "husk-1", backup: { bytes: 1, dropped } },
    },
  });
  expect(
    JobResultMessageSchema.safeParse(result(["untracked", "orb-backup"]))
      .success,
  ).toBe(true);
  expect(JobResultMessageSchema.safeParse(result(["session"])).success).toBe(
    false,
  );
});

test("control messages reject unknown fields, so a typo fails loudly", () => {
  expect(
    JobAckSchema.safeParse({ type: "job.ack", jobId: "j", jobID: "j" }).success,
  ).toBe(false);
});

describe("the relay rejects malformed POST /token bodies", () => {
  const malformed: [string, unknown][] = [
    [
      "a token.request message",
      { type: "token.request", request: { kind: "turn" } },
    ],
    ["no kind", {}],
    ["an unknown kind", { kind: "ssh" }],
    // Secrets are not a token kind, so code in a husk cannot ask for them.
    ["an env request", { kind: "env" }],
    ["a github request without a repo", { kind: "github", permission: "read" }],
    [
      "a github request with an unknown permission",
      {
        kind: "github",
        repo: "ceceradio/holographic-donkey",
        permission: "admin",
      },
    ],
    ["a JSON string", "turn"],
  ];
  for (const [name, body] of malformed) {
    test(name, () => {
      expect(RelayTokenRequestSchema.safeParse(body).success).toBe(false);
    });
  }
});

test("the relay status follows the token response", () => {
  const error = (code: "no-active-turn" | "repo-not-allowed" | "unavailable") =>
    relayTokenStatus({ ok: false, error: { code, message: "no" } });
  expect(
    relayTokenStatus({ ok: true, kind: "turn", token, expiresAt: at }),
  ).toBe(200);
  expect(error("no-active-turn")).toBe(403);
  expect(error("repo-not-allowed")).toBe(403);
  expect(error("unavailable")).toBe(503);
});

test("turn tokens are random and opaque", () => {
  const tokens = new Set(Array.from({ length: 100 }, generateTurnToken));
  expect(tokens.size).toBe(100);
  for (const t of tokens)
    expect(TurnTokenSchema.safeParse(t).success).toBe(true);
});

describe("wire framing rejects malformed input", () => {
  test("a stream frame shorter than its header", () => {
    expect(() => decodeStreamFrame(new Uint8Array([0, 0, 1]))).toThrow(
      ProtocolError,
    );
  });
  test("a stream frame for channel 0", () => {
    expect(() =>
      decodeStreamFrame(encodeStreamFrame(0, new Uint8Array([1]))),
    ).toThrow(ProtocolError);
  });
  test("a control frame that is not JSON", () => {
    expect(() => decodeHostMessage("{not json")).toThrow(ProtocolError);
    expect(() => decodeControlPlaneMessage("register")).toThrow(ProtocolError);
  });
  test("a control frame that is JSON but no known message", () => {
    expect(() => decodeHostMessage('{"type":"job.ack","jobId":"j"}')).toThrow(
      ProtocolError,
    );
  });
  test("a stream frame round-trips its channel ID and payload", () => {
    const frame = encodeStreamFrame(0xfffffffe, new Uint8Array([7, 8]));
    expect(decodeStreamFrame(frame).channelId).toBe(0xfffffffe);
    expect([...decodeStreamFrame(frame).payload]).toEqual([7, 8]);
  });
});
